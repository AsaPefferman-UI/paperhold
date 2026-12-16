// Redacting an area of a page (ADR 0009). Two ways, both checked after saving:
//  - Text only: when everything under the box is text Edit PDF can remove, those runs are
//    removed whole (the release 2 path) and the box is painted black.
//  - Picture: the page is replaced by a picture of itself, made by the editor with the boxes
//    already black. Core decodes the picture, refuses it unless every box is black in the pixels
//    it will embed, and rewrites the page so nothing of the old page stays reachable from it.
// Neither is certified redaction: other pages, bookmarks, attachments and metadata are not
// touched, and the editor says so.
import { unzlibSync } from 'fflate';
import {
  PDFArray,
  PDFDict,
  type PDFDocument,
  PDFName,
  PDFNumber,
  type PDFObject,
  type PDFPage,
  PDFRef,
  PDFStream,
} from 'pdf-lib';
import { PdfToolsError } from '../errors.ts';
import { sniffImage } from '../images.ts';
import { visualPage } from '../stamp.ts';
import { CONTENT_LIMITS, type Run } from './interpreter.ts';
import { type PageText, readContent, sha256 } from './page.ts';
import type { Removal } from './remove.ts';
import { Tokenizer } from './tokenizer.ts';

/** User space, [x1, y1, x2, y2]. */
export type Rect = [number, number, number, number];

export const REDACT_LIMITS = {
  /** Pages turned into pictures in one save. */
  pictures: 20,
  /** Pixels in one page picture (200 dpi on an A3 page is about 15.5 million). */
  pixels: 36_000_000,
  /** Lowest and highest picture density, dots per inch of the page as displayed. */
  minDpi: 72,
  maxDpi: 400,
  /** Form field tree nodes walked when dropping a page's fields. */
  fieldNodes: 100_000,
} as const;

/** Points added around a box before looking for what is under it. */
export const REDACT_PAD = 1;

export type Blocker =
  /** A picture, a drawing (a path) or a shading. */
  | 'drawing'
  /** A form XObject: embedded graphics whose text Edit PDF does not reach. */
  | 'graphics'
  /** Text that can't be removed. */
  | 'locked-text'
  /** A form field, comment or link (any annotation, shown or not). */
  | 'annotation'
  /** The page's content can't be read or is too complex. */
  | 'unreadable';

export const overlaps = (a: Rect, b: Rect) =>
  a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

export const padRect = (r: Rect, by: number): Rect => [r[0] - by, r[1] - by, r[2] + by, r[3] + by];

const quadRect = (q: [number, number][]): Rect => {
  const xs = q.map((p) => p[0]);
  const ys = q.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};

/** What an annotation is, for the editor's words: a link, a form field, a comment, or other. */
export type AnnotationKind = 'link' | 'field' | 'comment' | 'other';

const COMMENTS = new Set([
  'Text',
  'FreeText',
  'Line',
  'Square',
  'Circle',
  'Polygon',
  'PolyLine',
  'Highlight',
  'Underline',
  'Squiggly',
  'StrikeOut',
  'Stamp',
  'Caret',
  'Ink',
  'Popup',
  'Redact',
]);

/** One entry of a page's /Annots. */
export interface PageAnnotation {
  /** Its place in /Annots. */
  index: number;
  /** Its reference, or null when it is written inside /Annots. */
  ref: PDFRef | null;
  dict: PDFDict;
  /** User space, in order. */
  rect: Rect;
  subtype: string;
  kind: AnnotationKind;
}

/**
 * Every annotation of a page, hidden ones and pop-ups included (they still hold their text).
 * 'unreadable' when /Annots or an entry in it can't be read: redaction then can't know what is
 * under a box.
 */
export function pageAnnotations(page: PDFPage): PageAnnotation[] | 'unreadable' {
  const ctx = page.doc.context;
  const num = (v: unknown) => (v instanceof PDFNumber ? v.asNumber() : NaN);
  try {
    const raw = page.node.get(PDFName.of('Annots'));
    if (raw === undefined) return [];
    const annots = ctx.lookup(raw);
    if (!(annots instanceof PDFArray)) return 'unreadable';
    const out: PageAnnotation[] = [];
    for (let i = 0; i < annots.size(); i++) {
      const entry = annots.get(i);
      const annot = ctx.lookup(entry);
      if (annot === undefined) continue; // a dangling reference is nothing
      if (!(annot instanceof PDFDict)) return 'unreadable';
      const rect = ctx.lookup(annot.get(PDFName.of('Rect')));
      if (!(rect instanceof PDFArray) || rect.size() !== 4) return 'unreadable';
      const n = [0, 1, 2, 3].map((k) => num(ctx.lookup(rect.get(k))));
      if (!n.every(Number.isFinite)) return 'unreadable';
      const [x1, y1, x2, y2] = n as Rect;
      const sub = ctx.lookup(annot.get(PDFName.of('Subtype')));
      const subtype = sub instanceof PDFName ? sub.decodeText() : '';
      out.push({
        index: i,
        ref: entry instanceof PDFRef ? entry : null,
        dict: annot,
        rect: [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)],
        subtype,
        kind:
          subtype === 'Link'
            ? 'link'
            : subtype === 'Widget'
              ? 'field'
              : COMMENTS.has(subtype)
                ? 'comment'
                : 'other',
      });
    }
    return out;
  } catch {
    return 'unreadable';
  }
}

/** Every annotation's rect, user space (see `pageAnnotations`). */
export function allAnnotationRects(page: PDFPage): Rect[] | 'unreadable' {
  const all = pageAnnotations(page);
  return all === 'unreadable' ? all : all.map((a) => a.rect);
}

/**
 * The annotations a text-only redaction takes off a page (ADR 0009, amendment 1): every one
 * whose rect touches a box, padded, whatever its kind, with the rest of its thread on the page
 * (its pop-up, the annotation a pop-up belongs to, and replies to any of them).
 */
export interface AnnotationPlan {
  /** Entries of the page's /Annots to remove. */
  annots: PageAnnotation[];
  /**
   * The form fields that go with them (found from each annotation's /Parent and field keys,
   * whatever its /Subtype says), and the fields of the form tree they empty.
   */
  fields: PDFRef[];
  /**
   * Why they can't be taken out without leaving what is under the box, or changing another
   * page: null when they can.
   */
  locked: AnnotationLock | null;
}

export type AnnotationLock =
  /** /Annots or an entry in it can't be read. */
  | 'unreadable'
  /** The annotation (or its thread, or the page's /Annots array) is also on another page. */
  | 'shared'
  /** A form field whose value also shows, or is held, outside the box. */
  | 'field-elsewhere';

const MAX_FIELD_DEPTH = 64;

/** The refs listed in the /Annots of every page but `page`, and whether any shares its array. */
export function otherPagesAnnots(
  doc: PDFDocument,
  page: PDFPage,
): { refs: Set<string>; array: boolean } {
  const ctx = doc.context;
  const mine = page.node.get(PDFName.of('Annots'));
  const refs = new Set<string>();
  let array = false;
  for (const other of doc.getPages()) {
    if (other.node === page.node) continue;
    const raw = other.node.get(PDFName.of('Annots'));
    if (raw === undefined) continue;
    if (raw instanceof PDFRef && mine instanceof PDFRef && String(raw) === String(mine)) {
      array = true;
    }
    const list = ctx.lookup(raw);
    if (list instanceof PDFArray) {
      for (const e of list.asArray()) if (e instanceof PDFRef) refs.add(String(e));
    }
  }
  return { refs, array };
}

/** What a text-only redaction with these boxes (user space, padded already) takes off a page. */
export function annotationsUnder(
  doc: PDFDocument,
  page: PDFPage,
  areas: Rect[],
  /** `otherPagesAnnots(doc, page)`, when the caller already has it. */
  known?: ReturnType<typeof otherPagesAnnots>,
): AnnotationPlan {
  const ctx = doc.context;
  const all = pageAnnotations(page);
  if (all === 'unreadable') return { annots: [], fields: [], locked: 'unreadable' };
  const gone = new Set(all.filter((a) => areas.some((r) => overlaps(a.rect, r))));
  if (gone.size === 0) return { annots: [], fields: [], locked: null };
  const byRef = new Map(all.flatMap((a) => (a.ref ? [[String(a.ref), a] as const] : [])));
  const goneRefs = () => new Set([...gone].flatMap((a) => (a.ref ? [String(a.ref)] : [])));
  const others = known ?? otherPagesAnnots(doc, page);
  if (others.array) return { annots: [], fields: [], locked: 'shared' };
  let locked: AnnotationLock | null = null;
  const refKey = (v: unknown) => (v instanceof PDFRef ? String(v) : null);
  // The thread: grow until nothing changes (at most once per annotation).
  for (let changed = true; changed;) {
    changed = false;
    const refs = goneRefs();
    for (const a of [...gone]) {
      // Its pop-up, and the annotation a pop-up shows.
      for (const key of ['Popup', 'Parent']) {
        const k = refKey(a.dict.get(PDFName.of(key)));
        if (k === null) continue;
        const linked = byRef.get(k);
        if (linked && !gone.has(linked)) {
          gone.add(linked);
          changed = true;
        } else if (!linked && others.refs.has(k)) locked = 'shared';
      }
    }
    for (const a of all) {
      if (gone.has(a)) continue;
      // A reply to one, a pop-up of one, or a comment whose pop-up is one.
      const linked = ['IRT', 'Parent', 'Popup'].map((k) => refKey(a.dict.get(PDFName.of(k))));
      if (linked.some((k) => k !== null && refs.has(k))) {
        gone.add(a);
        changed = true;
      }
    }
  }
  const refs = goneRefs();
  if ([...refs].some((k) => others.refs.has(k))) locked = 'shared';
  // A form field's value goes with its last widget. Which annotations are widgets is read from
  // the field tree (a /Parent that is not an annotation, or field keys of its own), never from
  // /Subtype. If the field keeps a widget outside the box (here or on another page), its /Kids
  // don't list this one, or an ancestor holds a value or default it inherits, the value stays.
  const fields = new Map<string, PDFRef>();
  const annotLike = (d: PDFDict) => d.has(PDFName.of('Subtype')) || d.has(PDFName.of('Rect'));
  // Keys only a field has (a comment's /T is its author, so /T alone says nothing).
  const FIELD_KEYS = ['FT', 'V', 'DV', 'Ff', 'Opt'];
  const inherits = (from: PDFObject | undefined) => {
    let node = ctx.lookup(from);
    for (let d = 0; node instanceof PDFDict; d++) {
      if (d > MAX_FIELD_DEPTH || node.has(PDFName.of('V')) || node.has(PDFName.of('DV'))) {
        return true;
      }
      node = ctx.lookup(node.get(PDFName.of('Parent')));
    }
    return false;
  };
  for (const a of gone) {
    const parentRaw = a.dict.get(PDFName.of('Parent'));
    const parent = ctx.lookup(parentRaw);
    const fieldKid = parent instanceof PDFDict && !annotLike(parent);
    // An annotation's /Parent that is another annotation is its pop-up thread, handled above;
    // one that is an annotation on no page of this thread may be a field drawn as a widget.
    if (parent instanceof PDFDict && annotLike(parent) && a.subtype !== 'Popup') {
      if (!(parentRaw instanceof PDFRef && byRef.has(String(parentRaw)))) {
        locked ??= 'field-elsewhere';
      }
    }
    const merged = FIELD_KEYS.some((k) => a.dict.has(PDFName.of(k)));
    if (!fieldKid && !merged) continue;
    if (!fieldKid || a.dict.has(PDFName.of('T'))) {
      // The annotation is the field itself.
      if (a.dict.has(PDFName.of('Kids'))) locked ??= 'field-elsewhere';
      if (a.ref) fields.set(String(a.ref), a.ref);
      if (inherits(parentRaw)) locked ??= 'field-elsewhere';
      continue;
    }
    const kids = ctx.lookup((parent as PDFDict).get(PDFName.of('Kids')));
    if (
      !(parentRaw instanceof PDFRef) ||
      !a.ref ||
      !(kids instanceof PDFArray) ||
      !kids.asArray().some((k) => k instanceof PDFRef && String(k) === String(a.ref)) ||
      kids.asArray().some((k) => !(k instanceof PDFRef) || !refs.has(String(k)))
    ) {
      locked ??= 'field-elsewhere';
      continue;
    }
    fields.set(String(parentRaw), parentRaw);
    if (inherits((parent as PDFDict).get(PDFName.of('Parent')))) locked ??= 'field-elsewhere';
  }
  return {
    annots: [...gone].sort((x, y) => x.index - y.index),
    fields: [...fields.values()],
    locked,
  };
}

/** What taking annotations off a page leaves to check after saving. */
export interface AnnotationRemoval {
  page: number;
  /** User space, padded: no annotation of the saved page may touch one. */
  areas: Rect[];
  /** The removed annotations and the form fields that went with them: none may stay. */
  gone: string[];
  /**
   * Checks that don't use the plan's own lists. Values held by form fields that no page shows
   * before the change: after it there may be no others (a field left behind by a widget).
   */
  orphansBefore: Set<string>;
  /** The page's annotations and the thread links (/IRT, /Parent, /Popup) each had. */
  links: Map<string, string[]>;
}

const THREAD_KEYS = ['IRT', 'Parent', 'Popup'];
const MAX_ORPHAN_STEPS = 1_000_000;

/**
 * Objects holding a field value (/V or /DV) that no page shows: neither listed in a page's
 * /Annots nor having a /Kids descendant that is. Past the bound, every value counts (so a check
 * against an earlier result can't pass by running out).
 */
export function orphanFieldValues(doc: PDFDocument): Set<string> {
  const ctx = doc.context;
  const listed = new Set<string>();
  for (const page of doc.getPages()) {
    const list = ctx.lookup(page.node.get(PDFName.of('Annots')));
    if (list instanceof PDFArray) {
      for (const e of list.asArray()) if (e instanceof PDFRef) listed.add(String(e));
    }
  }
  const out = new Set<string>();
  let steps = 0;
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict)) continue;
    if (!obj.has(PDFName.of('V')) && !obj.has(PDFName.of('DV'))) continue;
    const key = String(ref);
    let shown = listed.has(key);
    const stack: [PDFObject | undefined, number][] = [[obj.get(PDFName.of('Kids')), 0]];
    const seen = new Set<string>([key]);
    while (!shown && stack.length > 0) {
      if (++steps > MAX_ORPHAN_STEPS) {
        out.add(`${key} (bound)`);
        break;
      }
      const [kids, depth] = stack.pop()!;
      const arr = ctx.lookup(kids);
      if (!(arr instanceof PDFArray) || depth > MAX_FIELD_DEPTH) continue;
      for (const k of arr.asArray()) {
        if (!(k instanceof PDFRef) || seen.has(String(k))) continue;
        seen.add(String(k));
        if (listed.has(String(k))) {
          shown = true;
          break;
        }
        const d = ctx.lookup(k);
        if (d instanceof PDFDict) stack.push([d.get(PDFName.of('Kids')), depth + 1]);
      }
    }
    if (!shown) out.add(key);
  }
  return out;
}

/** Nodes walked when unlinking removed annotations from the rest of the file. */
const MAX_UNLINK = 5_000_000;

/**
 * Take a plan's annotations off the page, their form fields out of the form, and every other
 * reference to them out of the file (a reply's /IRT on another page, a structure element's
 * object reference, the form's calculation order...), so nothing keeps them, or what they hold,
 * reachable. The sweep before saving then drops them and whatever only they reached: link
 * targets and actions, field values, appearance streams, pop-up text, attached files.
 */
export function removeAnnotations(
  doc: PDFDocument,
  page: PDFPage,
  pageIndex: number,
  plan: AnnotationPlan,
  areas: Rect[],
): AnnotationRemoval {
  const ctx = doc.context;
  const links = new Map<string, string[]>();
  const all = pageAnnotations(page);
  if (all !== 'unreadable') {
    for (const a of all) {
      if (!a.ref) continue;
      links.set(
        String(a.ref),
        THREAD_KEYS.filter((k) => a.dict.get(PDFName.of(k)) instanceof PDFRef),
      );
    }
  }
  const result: AnnotationRemoval = {
    page: pageIndex,
    areas,
    gone: [],
    orphansBefore: plan.annots.length === 0 ? new Set() : orphanFieldValues(doc),
    links,
  };
  if (plan.annots.length === 0) return result;
  if (plan.locked) throw new PdfToolsError('internal', 'An annotation plan was locked.');
  const raw = page.node.get(PDFName.of('Annots'));
  const list = ctx.lookup(raw);
  if (!(list instanceof PDFArray)) throw new PdfToolsError('internal', 'Annotations moved.');
  const drop = new Set(plan.annots.map((a) => a.index));
  for (let i = list.size() - 1; i >= 0; i--) if (drop.has(i)) list.remove(i);
  if (list.size() === 0) page.node.delete(PDFName.of('Annots'));

  const dead = new Set(plan.annots.flatMap((a) => (a.ref ? [String(a.ref)] : [])));
  // The fields go whether or not the form's /Fields reaches them: every other reference to them
  // (the calculation order, an action naming them, a parent's /Kids) is cut below.
  for (const f of plan.fields) dead.add(String(f));
  if (plan.fields.length > 0) {
    for (const k of dropFields(doc, dead, 'redact')) dead.add(k);
  }
  // Object references (a tagged file's link to the annotation) go with what they point at.
  const isObjr = (d: PDFDict) => {
    const obj = d.get(PDFName.of('Obj'));
    return obj instanceof PDFRef && dead.has(String(obj));
  };
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict && isObjr(obj)) dead.add(String(ref));
  }
  const isDead = (v: PDFObject | undefined) =>
    (v instanceof PDFRef && dead.has(String(v))) || (v instanceof PDFDict && isObjr(v));
  let steps = 0;
  const tooComplex = () =>
    new PdfToolsError(
      'too_large',
      'This PDF is too complex to remove the links, comments or form fields under a redaction box safely.',
    );
  for (const [ref, top] of ctx.enumerateIndirectObjects()) {
    if (dead.has(String(ref))) continue;
    const stack: PDFObject[] = [top instanceof PDFStream ? top.dict : top];
    while (stack.length > 0) {
      if (++steps > MAX_UNLINK) throw tooComplex();
      const o = stack.pop()!;
      if (o instanceof PDFArray) {
        for (let i = o.size() - 1; i >= 0; i--) {
          const e = o.get(i);
          if (isDead(e)) o.remove(i);
          else if (e instanceof PDFDict || e instanceof PDFArray) stack.push(e);
        }
      } else if (o instanceof PDFDict) {
        for (const [k, v] of o.entries()) {
          if (isDead(v)) o.delete(k);
          else if (v instanceof PDFDict || v instanceof PDFArray) stack.push(v);
        }
      }
    }
  }
  result.gone = [...dead];
  return result;
}

/** After saving: no annotation of the page touches a box, and nothing removed is in the file. */
export function verifyAnnotationsGone(out: PDFDocument, r: AnnotationRemoval): void {
  const fail = (why: string) => {
    throw new PdfToolsError(
      'internal',
      `A redaction could not be verified (${why}), so no file was made.`,
    );
  };
  const page = out.getPages()[r.page];
  if (!page) return fail('a page is missing');
  const rects = allAnnotationRects(page);
  if (rects === 'unreadable') fail('the page’s annotations can’t be read');
  else if (rects.some((a) => r.areas.some((b) => overlaps(a, b)))) {
    fail('a link, comment or form field is still under a box');
  }
  for (const key of r.gone) {
    const [num, gen] = key.split(' ').map(Number);
    if (out.context.lookup(PDFRef.of(num!, gen!)) !== undefined) {
      fail('a link, comment or form field that was under a box is still in the file');
    }
  }
  // Independent of what the plan found: no form field value is newly left with nothing showing
  // it (a field a widget under the box belonged to), and no annotation kept on the page lost a
  // thread link (part of its thread was removed, so it was part of a thread under a box).
  for (const key of orphanFieldValues(out)) {
    if (!r.orphansBefore.has(key)) fail('a form field’s value was left behind in the file');
  }
  for (const [key, had] of r.links) {
    const [num, gen] = key.split(' ').map(Number);
    const kept = out.context.lookup(PDFRef.of(num!, gen!));
    if (!(kept instanceof PDFDict)) continue;
    if (had.some((k) => !(kept.get(PDFName.of(k)) instanceof PDFRef))) {
      fail('a comment kept on the page lost part of its thread');
    }
  }
}

/**
 * What is under a box (user space) on a page: the runs to remove, whole and with the runs they
 * share replacement text with, and anything that stops the text-only way.
 */
export function underBox(
  page: PDFPage,
  text: PageText,
  box: Rect,
): { runs: Run[]; blockers: Blocker[] } {
  const area = padRect(box, REDACT_PAD);
  const blockers = new Set<Blocker>();
  const interp = text.interpretation;
  if (!text.content || text.refuse || interp.refuse) blockers.add('unreadable');
  if (interp.paints.some((p) => overlaps(p, area))) blockers.add('drawing');
  if (interp.forms.some((f) => overlaps(f, area))) blockers.add('graphics');
  // Annotations under the box are taken off the page with it, unless that can't be done
  // without leaving what is under the box (amendment 1).
  if (annotationsUnder(page.doc, page, [area]).locked) blockers.add('annotation');
  const hit = interp.runs.filter((r) => overlaps(quadRect(r.quad), area));
  const groups = new Set(hit.flatMap((r) => (r.group === null ? [] : [r.group])));
  const hits = new Set(hit);
  const runs = interp.runs.filter((r) => hits.has(r) || (r.group !== null && groups.has(r.group)));
  if (runs.some((r) => r.refuse !== null)) blockers.add('locked-text');
  // Text with guessed widths may reach further than its box says (other readers use the font's
  // own widths), so nothing on its page can be cleared by the text-only way.
  if (interp.runs.some((r) => r.guessed)) blockers.add('locked-text');
  return { runs, blockers: [...blockers] };
}

// ---------- Pictures ----------

export interface Picture {
  width: number;
  height: number;
  /** 8-bit RGB, row by row from the top. */
  rgb: Uint8Array;
}

const ascii = (b: Uint8Array, at: number, n: number) =>
  String.fromCharCode(...b.subarray(at, at + n));

/**
 * Decode a PNG the editor made from a canvas: 8-bit RGB or RGBA, not interlaced, fully opaque.
 * Anything else is refused, so the pixels checked are exactly the pixels embedded.
 */
export function decodePicture(b: Uint8Array): Picture {
  const bad = (why: string) =>
    new PdfToolsError('invalid_input', `The picture of a redacted page is not valid (${why}).`);
  if (sniffImage(b) !== 'png') throw bad('not a PNG');
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let o = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let type = -1;
  let interlace = -1;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (o + 12 <= b.length) {
    const len = view.getUint32(o);
    const name = ascii(b, o + 4, 4);
    if (o + 12 + len > b.length) throw bad('truncated');
    if (name === 'IHDR' && len >= 13) {
      width = view.getUint32(o + 8);
      height = view.getUint32(o + 12);
      depth = b[o + 16]!;
      type = b[o + 17]!;
      interlace = b[o + 20]!;
    } else if (name === 'IDAT') idat.push(b.subarray(o + 8, o + 8 + len));
    else if (name === 'IEND') {
      ended = true;
      break;
    }
    o += 12 + len;
  }
  if (!ended || idat.length === 0 || !width || !height) throw bad('incomplete');
  if (depth !== 8 || (type !== 2 && type !== 6) || interlace !== 0) throw bad('unexpected format');
  if (width * height > REDACT_LIMITS.pixels) {
    throw new PdfToolsError('too_large', 'The picture of a redacted page is too large.');
  }
  const channels = type === 6 ? 4 : 3;
  const stride = width * channels;
  const expected = (stride + 1) * height;
  const all = new Uint8Array(idat.reduce((n, d) => n + d.length, 0));
  let p = 0;
  for (const d of idat) {
    all.set(d, p);
    p += d.length;
  }
  let raw: Uint8Array;
  try {
    raw = unzlibSync(all, { out: new Uint8Array(expected) });
  } catch {
    throw bad('corrupt image data');
  }
  if (raw.length !== expected) throw bad('image data does not match its size');
  const rgb = new Uint8Array(width * height * 3);
  let prev = new Uint8Array(stride);
  let row = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? row[i - channels]! : 0;
      const up = prev[i]!;
      const c = i >= channels ? prev[i - channels]! : 0;
      let v = line[i]!;
      switch (filter) {
        case 0:
          break;
        case 1:
          v += a;
          break;
        case 2:
          v += up;
          break;
        case 3:
          v += (a + up) >> 1;
          break;
        case 4: {
          const pa = Math.abs(up - c);
          const pb = Math.abs(a - c);
          const pc = Math.abs(a + up - 2 * c);
          v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
          break;
        }
        default:
          throw bad('unknown filter');
      }
      row[i] = v & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const s = x * channels;
      if (channels === 4 && row[s + 3] !== 255) throw bad('it has transparent pixels');
      const d = (y * width + x) * 3;
      rgb[d] = row[s]!;
      rgb[d + 1] = row[s + 1]!;
      rgb[d + 2] = row[s + 2]!;
    }
    [prev, row] = [row, prev];
  }
  return { width, height, rgb };
}

/** A box as fractions of the page as displayed, from the top-left. */
export interface FractionBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Throws unless every pixel inside every box is pure black. Box edges are rounded inwards (the
 * editor paints them rounded outwards), so at most a one-pixel edge is not checked.
 */
export function checkBlackBoxes(pic: Picture, boxes: FractionBox[]): void {
  for (const b of boxes) {
    const x1 = Math.ceil(b.x * pic.width);
    const y1 = Math.ceil(b.y * pic.height);
    const x2 = Math.min(pic.width, Math.floor((b.x + b.width) * pic.width));
    const y2 = Math.min(pic.height, Math.floor((b.y + b.height) * pic.height));
    if (x2 <= x1 || y2 <= y1) {
      throw new PdfToolsError('invalid_input', 'A redaction box is too small.');
    }
    for (let y = y1; y < y2; y++) {
      for (let x = x1; x < x2; x++) {
        const i = (y * pic.width + x) * 3;
        if (pic.rgb[i] !== 0 || pic.rgb[i + 1] !== 0 || pic.rgb[i + 2] !== 0) {
          throw new PdfToolsError(
            'invalid_input',
            'The picture of a redacted page is not black under every box, so no file was made.',
          );
        }
      }
    }
  }
}

/** Page keys kept when a page becomes a picture; everything else goes. */
const KEEP = new Set(['Type', 'Parent', 'UserUnit']);

/** The refs in a page's /Annots, as strings. */
function annotRefs(page: PDFPage): string[] {
  const raw = page.node.get(PDFName.of('Annots'));
  const list = raw instanceof PDFRef ? page.doc.context.lookup(raw) : raw;
  const out = raw instanceof PDFRef ? [String(raw)] : [];
  if (list instanceof PDFArray) {
    for (const e of list.asArray()) if (e instanceof PDFRef) out.push(String(e));
  }
  return out;
}

/**
 * Take the page's form fields out of the form: widgets that were on the page, and fields left
 * with no widgets. Throws when the form can't be walked, rather than leave a field's value.
 */
function dropFields(
  doc: PDFDocument,
  gone: Set<string>,
  why: 'picture' | 'redact' = 'picture',
): Set<string> {
  const ctx = doc.context;
  const removed = new Set<string>();
  const acro = ctx.lookup(doc.catalog.get(PDFName.of('AcroForm')));
  if (acro === undefined) return removed;
  const fail = () => {
    throw new PdfToolsError(
      'invalid_input',
      why === 'picture'
        ? 'This file’s form can’t be read, so its page can’t be turned into a picture safely.'
        : 'This file’s form can’t be read, so a form field under a redaction box can’t be removed safely.',
    );
  };
  if (!(acro instanceof PDFDict)) fail();
  const form = acro as PDFDict;
  // XFA holds every field's data apart from the page; viewers fall back to the form without it.
  form.delete(PDFName.of('XFA'));
  form.delete(PDFName.of('NeedsRendering'));
  let steps = 0;
  /** Prune an array of field refs; true when the array ends up empty. */
  const prune = (arr: PDFArray, depth: number): boolean => {
    if (depth > 64) fail();
    for (let i = arr.size() - 1; i >= 0; i--) {
      if (++steps > REDACT_LIMITS.fieldNodes) fail();
      const e = arr.get(i);
      const key = e instanceof PDFRef ? String(e) : null;
      if (key && gone.has(key)) {
        arr.remove(i);
        removed.add(key);
        continue;
      }
      const node = ctx.lookup(e);
      if (!(node instanceof PDFDict)) continue;
      const kids = ctx.lookup(node.get(PDFName.of('Kids')));
      if (kids instanceof PDFArray && kids.size() > 0 && prune(kids, depth + 1)) {
        // Every widget of this field was on the page: the field (and its value) goes too.
        arr.remove(i);
        if (key) removed.add(key);
      }
    }
    return arr.size() === 0;
  };
  const fields = ctx.lookup(form.get(PDFName.of('Fields')));
  if (fields !== undefined && !(fields instanceof PDFArray)) fail();
  if (fields instanceof PDFArray) prune(fields, 0);
  const order = ctx.lookup(form.get(PDFName.of('CO')));
  if (order instanceof PDFArray) {
    for (let i = order.size() - 1; i >= 0; i--) {
      const e = order.get(i);
      if (e instanceof PDFRef && removed.has(String(e))) order.remove(i);
    }
  }
  return removed;
}

/** What turning a page into a picture leaves to check after saving. */
export interface PictureRemoval extends Removal {
  /** The page's old annotations: none may stay in the file. */
  oldAnnots: string[];
  /** The new content stream and image, as refs. */
  contents: string;
  image: string;
  /**
   * Every object in the file once the page was replaced (the picture's two excepted): the page
   * may reach none of them. Items drawn on it afterwards make new objects.
   */
  existing: Set<string>;
  /**
   * What the old page's resources held that no other page draws: none may stay in the file
   * (a shared or inherited resource dictionary would otherwise keep the old page's images).
   */
  leftovers: string[];
}

/**
 * The names content uses as operands (comments and strings are not uses), decoded as the
 * resources dictionary spells them. Null when the content can't be read for sure.
 */
function contentNames(content: Uint8Array): Set<string> | null {
  const tok = new Tokenizer(content);
  const out = new Set<string>();
  try {
    for (let t = tok.next(), steps = 0; t; t = tok.next()) {
      if (++steps > CONTENT_LIMITS.tokens) return null;
      if (t.type === 'name') {
        if (t.cut) return null;
        out.add(t.value);
      }
    }
  } catch {
    return null;
  }
  return out;
}

/** Whether a dictionary is a page or a page-tree node (walks stop there). */
const pageNode = (d: PDFDict) => {
  const t = d.get(PDFName.of('Type'));
  return t instanceof PDFName && (t.decodeText() === 'Page' || t.decodeText() === 'Pages');
};

/**
 * Every object reachable from `from`, not going into pages (a link to a page is not a use of
 * what the page draws). `onStream` sees each stream reached. Past the bound, everything counts
 * as reached.
 */
function reach(
  doc: PDFDocument,
  from: PDFObject[],
  seen: Set<string>,
  onStream?: (s: PDFStream) => void,
): void {
  const ctx = doc.context;
  const stack = [...from];
  let steps = 0;
  while (stack.length > 0) {
    if (++steps > 2_000_000) {
      for (const [ref] of ctx.enumerateIndirectObjects()) seen.add(String(ref));
      return;
    }
    let o = stack.pop()!;
    if (o instanceof PDFRef) {
      const key = String(o);
      if (seen.has(key)) continue;
      const next = ctx.lookup(o);
      if (next instanceof PDFDict && pageNode(next)) continue;
      seen.add(key);
      if (next === undefined) continue;
      o = next;
    }
    if (o instanceof PDFStream) {
      onStream?.(o);
      stack.push(o.dict);
    } else if (o instanceof PDFDict) {
      if (!pageNode(o)) stack.push(...o.values());
    } else if (o instanceof PDFArray) stack.push(...o.asArray());
  }
}

const unsafeShare = () =>
  new PdfToolsError(
    'invalid_input',
    'This page shares images, fonts or other parts with a page that can’t be read, so it can’t be turned into a picture safely.',
  );

/** A form XObject with no resources of its own: it uses those of the page drawing it. */
const borrows = (s: PDFStream) => {
  const sub = s.dict.get(PDFName.of('Subtype'));
  return (
    sub instanceof PDFName && sub.decodeText() === 'Form' && !s.dict.has(PDFName.of('Resources'))
  );
};

/**
 * Take out of the old page's resources (its own, a shared one, or one inherited from the page
 * tree) every entry no other page uses, so it goes from the file, and return the refs of what
 * those entries reached that must not stay. What another page names in its content, all that
 * reaches, and whatever the rest of the file links to outside the pages, stays. When it can't
 * be told whether another page uses something the old page used (its content can't be read, a
 * name can't be searched for, a form it draws borrows the page's resources), it refuses.
 */
function pruneResources(doc: PDFDocument, page: PDFPage): string[] {
  const ctx = doc.context;
  const res = page.node.Resources();
  if (!res) return [];
  const kinds = (r: PDFDict) =>
    r.entries().flatMap(([, v]) => {
      const d = ctx.lookup(v);
      return d instanceof PDFDict ? [d] : [];
    });
  // What the old page's entries reach (the dictionaries holding them excepted).
  const old = new Set<string>();
  for (const d of kinds(res)) reach(doc, d.values(), old);

  const used = new Set<string>();
  const unsure = new Set<string>();
  /** Per resource sub-dictionary: the names other pages use from it (or might). */
  const named = new Map<PDFDict, { sure: Set<string>; maybe: Set<string> }>();
  // The rest of the file: the catalog's entries other than the page tree (bookmarks, names,
  // optional content groups...).
  reach(
    doc,
    doc.catalog.entries().flatMap(([k, v]) => (k.decodeText() === 'Pages' ? [] : [v])),
    used,
  );
  for (const other of doc.getPages()) {
    if (other.node === page.node) continue;
    // Everything on the page outside its resources (annotations and their appearances...).
    reach(
      doc,
      other.node.entries().flatMap(([k, v]) => {
        const key = k.decodeText();
        return key === 'Resources' || key === 'Parent' ? [] : [v];
      }),
      used,
    );
    const r = other.node.Resources();
    if (!r) continue;
    const c = readContent(other);
    const named2 = c.content ? contentNames(c.content) : null;
    let borrowed = false;
    const sure = new Set<string>();
    const maybe = new Set<string>();
    const entries = kinds(r).flatMap((d) =>
      d.entries().map(([k, v]) => [d, k.decodeText(), v] as const),
    );
    for (const [d, name, v] of entries) {
      const use = named2 === null ? 'maybe' : named2.has(name) ? 'yes' : 'no';
      if (use === 'no') continue;
      const slot = named.get(d) ?? { sure: new Set<string>(), maybe: new Set<string>() };
      named.set(d, slot);
      (use === 'yes' ? slot.sure : slot.maybe).add(name);
      reach(doc, [v], use === 'yes' ? sure : maybe, (st) => {
        if (borrows(st)) borrowed = true;
      });
    }
    // A form that borrows the page's resources may use any of them.
    if (borrowed) {
      for (const [d, name, v] of entries) {
        const slot = named.get(d) ?? { sure: new Set<string>(), maybe: new Set<string>() };
        named.set(d, slot);
        slot.maybe.add(name);
        reach(doc, [v], maybe);
      }
    }
    for (const k of sure) used.add(k);
    for (const k of maybe) unsure.add(k);
  }

  // Refuse when something of the old page would stay only because another page might use it.
  for (const k of old) if (unsure.has(k) && !used.has(k)) throw unsafeShare();
  for (const d of kinds(res)) {
    const slot = named.get(d);
    for (const [k, v] of d.entries()) {
      const name = k.decodeText();
      if (slot?.sure.has(name)) continue;
      if (v instanceof PDFRef && used.has(String(v))) continue;
      if (slot?.maybe.has(name)) throw unsafeShare();
      d.delete(k);
    }
  }
  return [...old].filter((k) => !used.has(k));
}

/** A structure element or tree root (its /Type is optional, so its shape counts too). */
const structural = (d: PDFDict) => {
  const type = d.get(PDFName.of('Type'));
  const t = type instanceof PDFName ? type.decodeText() : '';
  return (
    t === 'StructElem' ||
    t === 'StructTreeRoot' ||
    (d.get(PDFName.of('S')) instanceof PDFName &&
      d.has(PDFName.of('P')) &&
      (d.has(PDFName.of('K')) || d.has(PDFName.of('Pg'))))
  );
};

/**
 * Replace a page with a picture of it. `hash` is the page's content hash from inspectText (the
 * page must be the one the picture was made from). The page dictionary is kept (bookmarks and
 * links to it stay valid), emptied of everything but its place in the page tree, and given the
 * picture as its only content. The structure tree goes (it describes the old content and may
 * quote its text), and so do the page's form fields.
 */
export async function replaceWithPicture(
  doc: PDFDocument,
  page: PDFPage,
  hash: string,
  png: Uint8Array,
  boxes: FractionBox[],
): Promise<PictureRemoval> {
  const content = readContent(page);
  if ((await sha256(content.content ?? new Uint8Array(0))) !== hash) {
    throw new PdfToolsError(
      'invalid_input',
      'The page changed since it was read. Open the file again.',
    );
  }
  const { width: W, height: H } = visualPage(page);
  const pic = decodePicture(png);
  const dpi = (pic.width / W) * 72;
  if (
    Math.abs(pic.width / pic.height - W / H) > 0.02 * (W / H) ||
    dpi < REDACT_LIMITS.minDpi ||
    dpi > REDACT_LIMITS.maxDpi
  ) {
    throw new PdfToolsError(
      'invalid_input',
      'The picture of a redacted page does not fit the page.',
    );
  }
  checkBlackBoxes(pic, boxes);

  const ctx = doc.context;
  const oldStreams = await Promise.all(content.streams.map((s) => sha256(s)));
  const top = page.node.get(PDFName.of('Contents'));
  const oldRefs = [...content.refs, ...(top instanceof PDFRef ? [top] : [])].map(String);
  const oldAnnots = annotRefs(page);
  dropFields(doc, new Set(oldAnnots));
  doc.catalog.delete(PDFName.of('StructTreeRoot'));
  doc.catalog.delete(PDFName.of('MarkInfo'));
  // Outline items can point into the structure tree (/SE) and so keep it, and the text it
  // quotes, in the file.
  for (const [, obj] of ctx.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict && obj.has(PDFName.of('SE'))) obj.delete(PDFName.of('SE'));
  }
  const leftovers = pruneResources(doc, page);

  const image = ctx.register(
    ctx.flateStream(pic.rgb, {
      Type: 'XObject',
      Subtype: 'Image',
      Width: pic.width,
      Height: pic.height,
      ColorSpace: 'DeviceRGB',
      BitsPerComponent: 8,
    }),
  );
  const draw = new TextEncoder().encode(`q ${W} 0 0 ${H} 0 0 cm /Pic Do Q`);
  const contents = ctx.register(ctx.flateStream(draw));
  for (const key of page.node.keys()) {
    if (!KEEP.has(key.decodeText())) page.node.delete(key);
  }
  const box = ctx.obj([0, 0, W, H]);
  page.node.set(PDFName.of('MediaBox'), box);
  page.node.set(PDFName.of('CropBox'), ctx.obj([0, 0, W, H]));
  page.node.set(PDFName.of('Rotate'), PDFNumber.of(0));
  page.node.set(PDFName.of('Resources'), ctx.obj({ XObject: { Pic: image } }));
  page.node.set(PDFName.of('Contents'), contents);
  const existing = new Set<string>();
  for (const [ref] of ctx.enumerateIndirectObjects()) existing.add(String(ref));
  existing.delete(String(contents));
  existing.delete(String(image));
  return {
    removed: [],
    kept: [],
    original: content.content ?? new Uint8Array(0),
    oldStreams,
    oldRefs,
    oldAnnots,
    contents: String(contents),
    image: String(image),
    existing,
    leftovers,
  };
}

/** After saving: the page draws only its picture, and nothing of the old page is in the file. */
export function verifyPicture(out: PDFDocument, page: PDFPage, r: PictureRemoval): void {
  const fail = (why: string) => {
    throw new PdfToolsError(
      'internal',
      `Turning a page into a picture could not be verified (${why}), so no file was made.`,
    );
  };
  const ctx = out.context;
  const keys = page.node.keys().map((k) => k.decodeText());
  const allowed = new Set([...KEEP, 'MediaBox', 'CropBox', 'Rotate', 'Resources', 'Contents']);
  // pdf-lib gives a page it draws on an empty /Annots array.
  const annots = ctx.lookup(page.node.get(PDFName.of('Annots')));
  if (annots instanceof PDFArray && annots.size() === 0) allowed.add('Annots');
  if (keys.some((k) => !allowed.has(k))) fail('the page kept some of its old entries');
  // The page draws its picture (opaque, the whole page); pdf-lib may wrap it in q/Q streams,
  // and items added on top come after it. None of those streams may be old (checked below).
  const top = page.node.get(PDFName.of('Contents'));
  const list = top instanceof PDFRef ? ctx.lookup(top) : top;
  const parts = list instanceof PDFArray ? list.asArray().map(String) : [String(top)];
  if (!parts.includes(r.contents)) fail('the page does not draw its picture');
  const res = ctx.lookup(page.node.get(PDFName.of('Resources')));
  const xobjects = res instanceof PDFDict ? ctx.lookup(res.get(PDFName.of('XObject'))) : undefined;
  if (!(xobjects instanceof PDFDict) || String(xobjects.get(PDFName.of('Pic'))) !== r.image) {
    fail('the page lost its picture');
  }
  // Nothing the page draws with may be an object from before (old fonts, images, forms).
  const stack: PDFObject[] = [top!, res!];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const o = stack.pop()!;
    if (o instanceof PDFRef) {
      const key = String(o);
      if (seen.has(key)) continue;
      seen.add(key);
      if (r.existing.has(key)) fail('the page still uses some of its old parts');
      const target = ctx.lookup(o);
      if (target) stack.push(target);
    } else if (o instanceof PDFDict) stack.push(...o.values());
    else if (o instanceof PDFArray) stack.push(...o.asArray());
    else if (o instanceof PDFStream) stack.push(...o.dict.values());
  }
  if (out.catalog.has(PDFName.of('StructTreeRoot'))) fail('the structure tree is still there');
  for (const [, obj] of ctx.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict && structural(obj))
      fail('part of the structure tree is still there');
  }
  const refOf = (key: string) => {
    const [num, gen] = key.split(' ').map(Number);
    return PDFRef.of(num!, gen!);
  };
  if (r.leftovers.some((key) => ctx.lookup(refOf(key)) !== undefined)) {
    fail('something only the old page drew is still in the file');
  }
  for (const ref of r.oldAnnots) {
    const [num, gen] = ref.split(' ').map(Number);
    if (ctx.lookup(PDFRef.of(num!, gen!)) !== undefined) {
      fail('a form field or comment of the page is still in the file');
    }
  }
}

/** Whether an object is a PDF dictionary that names this page as its /P (for tests). */
export const onPage = (obj: PDFObject | undefined, page: PDFPage) =>
  obj instanceof PDFDict && obj.get(PDFName.of('P')) === page.ref;
