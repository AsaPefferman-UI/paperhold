// Removing text for real. The page's decoded content has the chosen chains' bytes cut out
// (every other byte stays identical) and becomes the page's one new content stream; keys that
// can hold a copy of the old page (/Thumb, /PieceInfo) are dropped, and objects no longer
// reachable from the trailer are deleted, so no copy of the removed text is saved.
// pdf-lib writes the whole file again, so earlier incremental revisions are dropped too.
import {
  type PDFContext,
  type PDFDocument,
  PDFArray,
  PDFDict,
  PDFName,
  type PDFObject,
  type PDFPage,
  PDFRef,
  PDFStream,
} from 'pdf-lib';
import { PdfToolsError } from '../errors.ts';
import type { Run, ShowOp } from './interpreter.ts';
import { encodeInFont, type FontFacts, fontFacts } from './fontmap.ts';
import {
  decodeStream,
  MAX_CONTENT_BYTES,
  pageResources,
  readContent,
  readPageText,
  sha256,
} from './page.ts';

/** Cut the ops' byte ranges out of `content`, leaving their `keep` text in their place. */
export function splice(content: Uint8Array, ops: ShowOp[]): Uint8Array {
  const sorted = [...ops].sort((a, b) => a.start - b.start);
  const parts: Uint8Array[] = [];
  let at = 0;
  const enc = new TextEncoder();
  for (const op of sorted) {
    if (op.start < at || op.end > content.length || op.end < op.start) {
      throw new PdfToolsError('internal', 'Text to remove overlaps.');
    }
    parts.push(content.subarray(at, op.start));
    // A space either side keeps neighbouring tokens apart.
    parts.push(enc.encode(op.keep ? ` ${op.keep} ` : ' '));
    at = op.end;
  }
  parts.push(content.subarray(at));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
}

export interface Removal {
  /** The chains removed, as they were in the original content. */
  removed: Run[];
  /** The chains that stay, in order, as they were in the original content. */
  kept: Run[];
  /** The original decoded content. */
  original: Uint8Array;
  /**
   * The old streams that held something that goes (all of a page turned into a picture; the
   * ones a cut overlaps, in the joined content, for text taken out), and their SHA-256. No
   * stream may be one of them, or hold one of them, after saving.
   */
  oldParts: Uint8Array[];
  oldStreams: string[];
  /**
   * The SHA-256 of the old streams no cut touched: they stay on the page as they were, so their
   * bytes stay visible on purpose, and a cut stream with the same bytes is no secret.
   */
  keptParts: string[];
  /** The page's old /Contents references: none may survive unless an unedited page uses it. */
  oldRefs: string[];
  /** Chains rewritten in place (Edit text, route 1): each must read back exactly as written. */
  rewrites?: Rewrite[];
}

/** What a chain rewritten in place must read back as. */
export interface Rewrite {
  /** The original chain's id: the new chain stands where it stood among the kept chains. */
  id: number;
  /** The new show operator, exactly as written (`<codes> Tj`). */
  show: string;
  glyphs: number;
  font: string;
  fontSize: number;
  matrix: Run['matrix'];
  /** Tz / 100 the new chain is drawn with. */
  scale: number;
}

/** New words for a chain, drawn in the chain's own font (ADR 0010, route 1). */
export interface RewriteRequest {
  text: string;
  /** Horizontal scaling in percent (90 to 100), only when the user chose Squeeze to fit. */
  squeeze?: number;
}

/** Whether a chain is level, upright text (no rotation or skew). */
const isLevel = (m: Run['matrix']) =>
  Math.abs(m[1]) <= 1e-9 * Math.abs(m[0]) &&
  Math.abs(m[2]) <= 1e-9 * Math.abs(m[3]) &&
  m[0] > 0 &&
  m[3] > 0;

const hex = (codes: number[], length: 1 | 2) =>
  codes
    .map((c) =>
      c
        .toString(16)
        .toUpperCase()
        .padStart(length * 2, '0'),
    )
    .join('');
const num = (n: number) => String(Math.round(n * 10_000) / 10_000);

/**
 * Remove chains (by id) from a page, after checking the page's content still has `hash`.
 * The page gets one new content stream; its old streams are left for `sweepUnreachable`,
 * which deletes them unless another page still uses them.
 * Throws `invalid_input` when the page changed or a chain can't be removed.
 */
export async function removeRuns(
  doc: PDFDocument,
  page: PDFPage,
  hash: string,
  ids: number[],
  rewrite: Map<number, RewriteRequest> = new Map(),
): Promise<Removal> {
  const text = readPageText(page);
  if (!text.content) throw new PdfToolsError('invalid_input', 'This page’s text can’t be edited.');
  if ((await sha256(text.content)) !== hash) {
    throw new PdfToolsError(
      'invalid_input',
      'The page changed since its text was read. Open the file again.',
    );
  }
  const interp = text.interpretation;
  if (text.refuse ?? interp.refuse) {
    throw new PdfToolsError('invalid_input', 'This page’s text can’t be edited.');
  }
  const byId = new Map(interp.runs.map((r) => [r.id, r]));
  const removed: Run[] = [];
  for (const id of new Set([...ids, ...rewrite.keys()])) {
    const run = byId.get(id);
    if (!run) throw new PdfToolsError('invalid_input', 'Some text to remove was not found.');
    if (run.refuse) {
      throw new PdfToolsError('invalid_input', 'Some of the chosen text can’t be removed.');
    }
    removed.push(run);
  }
  if (ids.some((id) => rewrite.has(id))) {
    throw new PdfToolsError('invalid_input', 'The same text can’t be both removed and edited.');
  }
  const gone = new Set(removed.map((r) => r.id));
  const rewrites: Rewrite[] = [];
  const cuts: ShowOp[] = [];
  for (const run of removed) {
    const want = rewrite.get(run.id);
    if (!want) {
      cuts.push(...run.ops);
      continue;
    }
    const { show, scale, glyphs } = rewriteShow(page, run, want, interp.used.get(run.font!));
    const [first, ...rest] = run.ops;
    // The chain's own line step (' and ") stays; then the new words; then the chain's Tz back.
    const keep = [first!.keep, scale !== run.scale ? `${num(scale * 100)} Tz` : '', show]
      .concat(scale !== run.scale ? [`${num(run.scale * 100)} Tz`] : [])
      .filter(Boolean)
      .join(' ');
    cuts.push({ ...first!, keep }, ...rest);
    rewrites.push({
      id: run.id,
      show,
      glyphs,
      font: run.font!,
      fontSize: run.fontSize,
      matrix: run.matrix,
      scale,
    });
  }
  // A span of replacement text goes only with all of its text, and then its BDC/EMC go too.
  for (const span of interp.spans) {
    if (!span.runs.some((id) => gone.has(id))) continue;
    if (!span.runs.every((id) => gone.has(id)) || span.cuts.length !== 2) {
      throw new PdfToolsError(
        'invalid_input',
        'Some of the chosen text shares hidden replacement text with other text: remove them together.',
      );
    }
    cuts.push(...span.cuts);
  }
  const kept = interp.runs.filter((r) => !gone.has(r.id));
  // The old streams that hold something that goes: those a cut overlaps, placed in the joined
  // content as viewers read it (a string may start in one stream and end in another). The
  // others stay on the page as they were, so a copy of one is no copy of what goes; pdf-lib
  // wraps a page it draws on in "q" and "Q" streams, and painting the box wraps it again with
  // streams of the same bytes. If the streams don't add up to the content, all of them count.
  const parts: Uint8Array[] = [];
  const untouched: Uint8Array[] = [];
  const joined = text.streams.reduce((n, s) => n + s.length, 0) + text.streams.length - 1;
  let at = 0;
  for (const s of text.streams) {
    const start = at;
    at += s.length + 1;
    const end = start + s.length;
    if (joined !== text.content.length || cuts.some((c) => c.start < end && c.end > start)) {
      parts.push(s);
    } else untouched.push(s);
  }
  const oldParts = parts.filter((s) => s.length > 0);
  const oldStreams = await Promise.all(oldParts.map((b) => sha256(b)));
  const keptParts = await Promise.all(untouched.map((b) => sha256(b)));
  // Read before the page gets its new stream.
  const contents = page.node.get(PDFName.of('Contents'));
  const oldRefs = [...text.refs, ...(contents instanceof PDFRef ? [contents] : [])].map(String);
  const ctx = doc.context;
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(splice(text.content, cuts))));
  page.node.delete(PDFName.of('Thumb'));
  page.node.delete(PDFName.of('PieceInfo'));
  return {
    removed,
    kept,
    original: text.content,
    oldParts,
    oldStreams,
    keptParts,
    oldRefs,
    ...(rewrites.length > 0 ? { rewrites } : {}),
  };
}

/** Why a chain can't be rewritten in its own font, apart from its font (null when it can). */
export type InPlaceRunReason = 'mixed-line' | 'not-level' | 'hidden' | 'replacement-text';

export function inPlaceRun(run: Run): InPlaceRunReason | null {
  if (!run.uniform || run.font === null) return 'mixed-line';
  if (run.hidden) return 'hidden';
  if (run.spans.length > 0 || run.group !== null) return 'replacement-text';
  if (!isLevel(run.matrix)) return 'not-level';
  return null;
}

/** The font dictionary a page's resources name `name`, if any. */
function pageFont(page: PDFPage, name: string): PDFDict | undefined {
  let resources: PDFDict | undefined;
  try {
    resources = page.node.Resources();
  } catch {
    return undefined;
  }
  const ctx = page.doc.context;
  const deref = (v: PDFObject | undefined) => (v instanceof PDFRef ? ctx.lookup(v) : v);
  const fonts = deref(resources?.get(PDFName.of('Font')));
  const d = fonts instanceof PDFDict ? deref(fonts.get(PDFName.of(name))) : undefined;
  return d instanceof PDFDict ? d : undefined;
}

/**
 * Facts about the font a page names `name`, read as the interpreter reads it, given the codes
 * the page shows with it.
 */
export function pageFontFacts(
  page: PDFPage,
  name: string,
  used: ReadonlySet<number> | undefined,
): FontFacts | undefined {
  const dict = pageFont(page, name);
  const info = dict ? pageResources(page).font(name) : undefined;
  return dict && info ? fontFacts(page.doc.context, dict, info, used) : undefined;
}

/** Route 1 for one chain: its new show operator, or `invalid_input` saying why not. */
export function rewriteShow(
  page: PDFPage,
  run: Run,
  want: RewriteRequest,
  used: ReadonlySet<number> | undefined,
) {
  const no = (why: string) => new PdfToolsError('invalid_input', why);
  const text = want.text;
  if (typeof text !== 'string' || text.length === 0 || text.length > 1000 || /[\r\n]/.test(text)) {
    throw no('Edited text must be one line of 1 to 1,000 characters.');
  }
  const squeeze = want.squeeze;
  if (
    squeeze !== undefined &&
    (typeof squeeze !== 'number' || !Number.isInteger(squeeze) || squeeze < 90 || squeeze > 100)
  ) {
    throw no('A change is not valid.');
  }
  if (inPlaceRun(run) !== null) throw no('This line can’t be edited in its own font.');
  const facts = pageFontFacts(page, run.font!, used);
  if (!facts || facts.refuse) throw no('This line can’t be edited in its own font.');
  const encoded = encodeInFont(facts, text);
  if ('missing' in encoded) {
    throw no(`These characters aren’t in this line’s font: ${encoded.missing.join(' ')}`);
  }
  const scale = squeeze === undefined ? run.scale : (run.scale * squeeze) / 100;
  return {
    show: `<${hex(encoded.codes, facts.codeLength)}> Tj`,
    scale,
    glyphs: encoded.codes.length,
  };
}

/** Children of a PDF object: the refs it points to, and direct containers to walk. */
function children(obj: PDFObject): PDFObject[] {
  if (obj instanceof PDFDict) return [...obj.values()];
  if (obj instanceof PDFArray) return obj.asArray();
  if (obj instanceof PDFStream) {
    // Not /Length: pdf-lib writes every stream's length as a direct number when it saves, so an
    // indirect length object would be left over, unreachable, in the output.
    return [...obj.dict.entries()].filter(([k]) => k !== PDFName.of('Length')).map(([, v]) => v);
  }
  return [];
}

/** At most this many objects are walked; real files stay far below. */
/** The walk is as long as the file is large: a real one of hundreds of MB stays well below. */
const MAX_SWEEP = 50_000_000;

/** The refs reachable from the trailer. Throws `too_large` past MAX_SWEEP steps. */
export function reachable(
  ctx: PDFContext,
  tooLarge = 'This PDF is too complex to remove text from safely.',
): Set<string> {
  const seen = new Set<string>();
  const stack: PDFObject[] = [];
  const t = ctx.trailerInfo;
  for (const v of [t.Root, t.Info, t.Encrypt, t.ID]) if (v) stack.push(v);
  let steps = 0;
  while (stack.length > 0) {
    if (++steps > MAX_SWEEP) {
      // Never a partial sweep: an object left unvisited could be a copy of removed text.
      throw new PdfToolsError('too_large', tooLarge);
    }
    const obj = stack.pop()!;
    if (obj instanceof PDFRef) {
      const key = String(obj);
      if (seen.has(key)) continue;
      seen.add(key);
      const target = ctx.lookup(obj);
      if (target) stack.push(target);
      continue;
    }
    for (const c of children(obj)) stack.push(c);
  }
  return seen;
}

/** Delete indirect objects that nothing reachable from the trailer refers to. */
export function sweepUnreachable(ctx: PDFContext, tooLarge?: string): number {
  const seen = reachable(ctx, tooLarge);
  let deleted = 0;
  for (const [ref] of ctx.enumerateIndirectObjects()) {
    if (!seen.has(String(ref))) {
      ctx.delete(ref);
      deleted++;
    }
  }
  return deleted;
}

const sameMatrix = (a: Run['matrix'], b: Run['matrix']) =>
  a.every((v, i) => Math.abs(v - b[i]!) <= 1e-6 * Math.max(1, Math.abs(v)));

const opBytes = (content: Uint8Array, run: Run) =>
  run.ops.map((o) => content.subarray(o.start, o.end));

const equalBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/** The objects a page's /Contents names: the entry itself and, for an array, its entries. */
function contentRefs(page: PDFPage): string[] {
  const refs: string[] = [];
  const top = page.node.get(PDFName.of('Contents'));
  if (top instanceof PDFRef) refs.push(String(top));
  const value = top instanceof PDFRef ? page.doc.context.lookup(top) : top;
  if (value instanceof PDFArray) {
    for (let i = 0; i < value.size(); i++) {
      const e = value.get(i);
      if (e instanceof PDFRef) refs.push(String(e));
    }
  }
  return refs;
}

/**
 * The edited pages whose old content objects are still in `doc` (after `sweepUnreachable`, so
 * something still refers to them: a comment's appearance, a font entry, an unknown key) other
 * than through an unedited page's /Contents. Saving would keep a copy of the removed text.
 * Only references are compared, so no stream is decoded.
 */
export function oldContentKept(doc: PDFDocument, removals: Map<number, Removal>): number[] {
  const allowedRefs = new Set<string>();
  for (const [i, page] of doc.getPages().entries()) {
    if (removals.has(i)) continue;
    for (const r of contentRefs(page)) allowedRefs.add(r);
  }
  const kept: number[] = [];
  for (const [i, removal] of removals) {
    const still = removal.oldRefs.some((ref) => {
      if (allowedRefs.has(ref)) return false;
      const [num, gen] = ref.split(' ').map(Number);
      return doc.context.lookup(PDFRef.of(num!, gen!)) !== undefined;
    });
    if (still) kept.push(i);
  }
  return kept.sort((a, b) => a - b);
}

/** Old streams shorter than this are looked for only whole, not inside other streams. */
const MIN_NEEDLE = 8;
/**
 * How far other streams are decoded to look for an old stream inside them (or as far as the
 * longest old content, if longer): content-sized streams are searched, and an image is not
 * decoded past this.
 */
const NEEDLE_BUDGET = 1024 * 1024;

/**
 * Check a saved result by reading it again: on each edited page the text that stayed is drawn
 * by the same bytes in the same place, in order (new text may follow); no stream in the file
 * decodes to an edited page's old content, or to an old stream of it that held something
 * removed; no stream decoding to at most 1 MB (or the old content's length) holds such a
 * stream of 8 bytes or longer inside it; and every object in the file is reachable. An old
 * stream whose bytes are still drawn on purpose (an unedited page's stream, or an untouched one
 * on an edited page) is not looked for. Shorter old streams are looked for only whole, so a
 * secret split over several of them and copied inside a larger stream is not caught; neither
 * is a copy inside a stream that decodes to more than that. Throws `internal` when any check fails.
 */
export async function verifyRemovals(
  out: PDFDocument,
  removals: Map<number, Removal>,
): Promise<void> {
  const fail = (why: string) => {
    throw new PdfToolsError(
      'internal',
      `Removing text could not be verified (${why}), so no file was made.`,
    );
  };
  const pages = out.getPages();
  const allowed = new Set<string>();
  for (const [i, page] of pages.entries()) {
    if (removals.has(i)) continue;
    for (const s of readContent(page).streams) allowed.add(await sha256(s));
  }
  // pdf-lib keeps object numbers when it saves, so an old content object that is still in the
  // file is still referenced from somewhere (a comment's appearance, an XObject, /Info...).
  // The op refuses this before saving; this is the backstop.
  if (oldContentKept(out, removals).length > 0) {
    fail('the page’s old content is also used elsewhere in the file, such as by a comment');
  }
  for (const [i, removal] of removals) {
    const page = pages[i];
    if (!page) fail('a page is missing');
    const text = readPageText(page!);
    if (!text.content || text.refuse || text.interpretation.refuse) fail('a page can’t be read');
    const now = text.interpretation.runs;
    // Kept chains and rewritten ones, in the order they were on the page.
    const expected: (Run | Rewrite)[] = [...removal.kept, ...(removal.rewrites ?? [])].sort(
      (x, y) => x.id - y.id,
    );
    if (now.length < expected.length) fail('some text that should stay is gone');
    for (const [k, before] of expected.entries()) {
      const after = now[k]!;
      if ('show' in before) {
        const ops = opBytes(text.content!, after);
        if (
          ops.length !== 1 ||
          new TextDecoder('latin1').decode(ops[0]) !== before.show ||
          after.glyphs !== before.glyphs ||
          after.font !== before.font ||
          after.fontSize !== before.fontSize ||
          Math.abs(after.scale - before.scale) > 1e-6 ||
          !sameMatrix(before.matrix, after.matrix)
        ) {
          fail('edited text did not read back as written');
        }
        continue;
      }
      const a = opBytes(removal.original, before);
      const b = opBytes(text.content!, after);
      if (
        a.length !== b.length ||
        !a.every((x, j) => equalBytes(x, b[j]!)) ||
        before.glyphs !== after.glyphs ||
        !sameMatrix(before.matrix, after.matrix)
      ) {
        fail('some text that should stay changed');
      }
    }
  }
  const forbidden = new Set<string>();
  let longest = 0;
  const empty = await sha256(new Uint8Array(0));
  const latin1 = new TextDecoder('latin1');
  /** Old streams to look for inside others: a copy may hold one with more around it. */
  const needles: string[] = [];
  // Bytes still drawn on purpose: unedited pages' streams, and old streams no cut touched.
  const visible = new Set(allowed);
  for (const removal of removals.values()) for (const h of removal.keptParts) visible.add(h);
  for (const removal of removals.values()) {
    forbidden.add(await sha256(removal.original));
    for (const h of removal.oldStreams) forbidden.add(h);
    // An empty stream is no copy of anything (a page with no content, or none readable).
    forbidden.delete(empty);
    longest = Math.max(longest, removal.original.length);
    for (const part of removal.oldParts) {
      // Shorter ones (a ") Tj ET" ending a string begun in the stream before) are in many
      // streams that hold nothing of the page; they are still looked for whole.
      if (part.length >= MIN_NEEDLE && !visible.has(await sha256(part))) {
        needles.push(latin1.decode(part));
      }
    }
  }
  for (const h of visible) forbidden.delete(h);
  const ctx = out.context;
  // Streams are decoded this far when looking inside them; past it, only a whole copy counts.
  const budget = Math.min(MAX_CONTENT_BYTES, Math.max(longest, NEEDLE_BUDGET));
  for (const [, obj] of ctx.enumerateIndirectObjects()) {
    // Every stream, whatever its dictionary says.
    if (!(obj instanceof PDFStream)) continue;
    const bytes = decodeStream(ctx, obj, needles.length > 0 ? budget : Math.min(longest, budget));
    if (typeof bytes === 'string') continue;
    const hash = await sha256(bytes);
    if (forbidden.has(hash)) fail('an old copy of the page is still in the file');
    // Another page's own stream holds nothing of this one (its text is that page's).
    if (needles.length === 0 || allowed.has(hash)) continue;
    const s = latin1.decode(bytes);
    if (needles.some((n) => n.length <= s.length && s.includes(n))) {
      fail('an old copy of the page is still in the file');
    }
  }
  const seen = reachable(ctx);
  for (const [ref] of ctx.enumerateIndirectObjects()) {
    if (!seen.has(String(ref))) fail('the file has unused objects');
  }
}
