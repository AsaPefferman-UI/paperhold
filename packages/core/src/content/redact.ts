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
  PDFHexString,
  PDFName,
  PDFNumber,
  type PDFObject,
  type PDFPage,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
} from 'pdf-lib';
import { PdfToolsError } from '../errors.ts';
import { sniffImage } from '../images.ts';
import { visualPage } from '../stamp.ts';
import { CONTENT_LIMITS, type Run } from './interpreter.ts';
import { MAX_CONTENT_BYTES, type PageText, decodeStream, readContent, sha256 } from './page.ts';
import type { Removal } from './remove.ts';
import { wrongGeneration } from './refs.ts';
import { type Token, Tokenizer } from './tokenizer.ts';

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
  /** Where viewers show it, user space, in order (`shownRect`: not always its /Rect). */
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
      if (annot === undefined) {
        // A reference with the wrong generation can be an annotation to pdf.js (see
        // content/refs.ts), so the page can't be read the way a viewer may read it. (The edit
        // op refuses such files for removal anyway; this lets the editor say so first.)
        if (entry instanceof PDFRef && wrongGeneration(ctx, entry)) return 'unreadable';
        continue; // a reference to no object at all is nothing to any reader
      }
      if (!(annot instanceof PDFDict)) return 'unreadable';
      const rect = ctx.lookup(annot.get(PDFName.of('Rect')));
      if (!(rect instanceof PDFArray) || rect.size() !== 4) return 'unreadable';
      const n = [0, 1, 2, 3].map((k) => num(ctx.lookup(rect.get(k))));
      if (!n.every(Number.isFinite)) return 'unreadable';
      const [x1, y1, x2, y2] = n as Rect;
      const sub = ctx.lookup(annot.get(PDFName.of('Subtype')));
      const subtype = sub instanceof PDFName ? sub.decodeText() : '';
      const own: Rect = [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
      const shown = shownRect(ctx, annot, subtype, own);
      if (shown === 'unreadable') return 'unreadable';
      out.push({
        index: i,
        ref: entry instanceof PDFRef ? entry : null,
        dict: annot,
        rect: shown,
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

/** Whether pdf.js finds an appearance stream for the annotation (`Annotation.setAppearance`). */
function hasAppearance(ctx: PDFDocument['context'], annot: PDFDict): boolean {
  const ap = ctx.lookup(annot.get(PDFName.of('AP')));
  if (!(ap instanceof PDFDict)) return false;
  const n = ctx.lookup(ap.get(PDFName.of('N')));
  if (n instanceof PDFStream) return true;
  if (!(n instanceof PDFDict)) return false;
  const as = ctx.lookup(annot.get(PDFName.of('AS')));
  return as instanceof PDFName && ctx.lookup(n.get(as)) instanceof PDFStream;
}

/** pdf.js's size of a Text note's icon when the note has no appearance stream. */
const NOTE_ICON = 22;

/**
 * The border width pdf.js draws a no-appearance comment with (`setBorderStyle`, `setWidth`,
 * then `width || 1`): /BS /W when /BS is a border style dictionary (1 when /W is missing or
 * not a number), else /Border's third number, else 0; a width over half the /Rect's width or
 * height counts as 1.
 */
function pdfjsBorderWidth(ctx: PDFDocument['context'], annot: PDFDict, own: Rect): number {
  const num = (v: PDFObject | undefined) => {
    const n = ctx.lookup(v);
    return n instanceof PDFNumber ? n.asNumber() : undefined;
  };
  let width = 1;
  const set = (w: PDFObject | undefined) => {
    const raw = ctx.lookup(w);
    if (raw instanceof PDFName) width = 0;
    const n = num(w);
    if (n === undefined) return;
    const half = [(own[2] - own[0]) / 2, (own[3] - own[1]) / 2];
    width = n > 0 && half[0]! > 0 && half[1]! > 0 && (n > half[0]! || n > half[1]!) ? 1 : n;
  };
  if (annot.has(PDFName.of('BS'))) {
    const bs = ctx.lookup(annot.get(PDFName.of('BS')));
    const type = bs instanceof PDFDict ? ctx.lookup(bs.get(PDFName.of('Type'))) : undefined;
    if (bs instanceof PDFDict && (type === undefined || type === PDFName.of('Border'))) {
      set(bs.get(PDFName.of('W')));
    }
  } else if (annot.has(PDFName.of('Border'))) {
    const border = ctx.lookup(annot.get(PDFName.of('Border')));
    if (border instanceof PDFArray) {
      if (border.size() >= 3) set(border.get(2));
      else if (border.size() === 0) width = 0;
    }
  } else width = 0;
  return width || 1;
}

const meetsRect = (a: Rect, b: Rect) =>
  a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];

/**
 * Where pdf.js (and other viewers) show an annotation, user space, from its normalised /Rect
 * (reviews 5 and 6 of amendment 1). With an appearance stream, its /Rect. Without one:
 * - a Text note is a 22 pt icon hanging from the /Rect's top-left corner, whatever the /Rect's
 *   size (pdf.js `TextAnnotation`, as Acrobat);
 * - a Highlight, Underline, Squiggly or StrikeOut is drawn at its /QuadPoints, wherever they are
 *   (`getQuadPoints(dict, null)`): the quads' box, and for a Squiggly its wave, a third of each
 *   quad's height above and below its bottom edge. Quads that can't be read are refused;
 * - an Ink, Line, Polygon or PolyLine comment is drawn from its own points (/InkList, /L,
 *   /Vertices), clipped to its /Rect; when the points, padded by two border widths, miss the
 *   /Rect, pdf.js draws them in that padded box instead. A Line's box grows by a border width.
 */
function shownRect(
  ctx: PDFDocument['context'],
  annot: PDFDict,
  subtype: string,
  own: Rect,
): Rect | 'unreadable' {
  const quads = QUAD_DRAWN.has(subtype);
  if (subtype !== 'Text' && !quads && !DRAWN_FROM_POINTS.has(subtype)) return own;
  if (hasAppearance(ctx, annot)) return own;
  if (subtype === 'Text') return [own[0], own[3] - NOTE_ICON, own[0] + NOTE_ICON, own[3]];
  const nums = (v: PDFObject | undefined): number[] | null => {
    const a = ctx.lookup(v);
    if (!(a instanceof PDFArray)) return null;
    const out = a.asArray().map((x) => {
      const n = ctx.lookup(x);
      return n instanceof PDFNumber ? n.asNumber() : NaN;
    });
    return out.every(Number.isFinite) ? out : null;
  };
  if (quads) {
    if (!annot.has(PDFName.of('QuadPoints'))) return own; // pdf.js draws nothing
    const q = nums(annot.get(PDFName.of('QuadPoints')));
    if (q === null || q.length === 0 || q.length % 8 !== 0) return 'unreadable';
    const box: Rect = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i < q.length; i += 8) {
      const xs = [q[i]!, q[i + 2]!, q[i + 4]!, q[i + 6]!];
      const ys = [q[i + 1]!, q[i + 3]!, q[i + 5]!, q[i + 7]!];
      const [x1, x2] = [Math.min(...xs), Math.max(...xs)];
      let [y1, y2] = [Math.min(...ys), Math.max(...ys)];
      if (subtype === 'Squiggly') [y1, y2] = [y1 - (y2 - y1) / 3, y1 + (y2 - y1) / 3];
      box[0] = Math.min(box[0], x1);
      box[1] = Math.min(box[1], y1);
      box[2] = Math.max(box[2], x2);
      box[3] = Math.max(box[3], y2);
    }
    return box;
  }
  const width = pdfjsBorderWidth(ctx, annot, own);
  const pad = 2 * width;
  let points: number[] = [];
  if (subtype === 'Line') {
    // pdf.js: `lookupRect(L, [0, 0, 0, 0])`, normalised; only its corners count.
    const l = nums(annot.get(PDFName.of('L')));
    const [a, b, c, d] = l && l.length === 4 ? l : [0, 0, 0, 0];
    points = [Math.min(a!, c!), Math.min(b!, d!), Math.max(a!, c!), Math.max(b!, d!)];
  } else if (subtype === 'Polygon' || subtype === 'PolyLine') {
    const v = nums(annot.get(PDFName.of('Vertices')));
    if (v === null) return own; // pdf.js draws nothing
    points = v;
  } else {
    const list = ctx.lookup(annot.get(PDFName.of('InkList')));
    if (!(list instanceof PDFArray)) return own; // pdf.js draws nothing
    for (const stroke of list.asArray()) {
      if (!(ctx.lookup(stroke) instanceof PDFArray)) continue;
      const p = nums(stroke);
      if (p === null) return 'unreadable';
      points.push(...p);
    }
  }
  let rect = own;
  if (points.length >= 2) {
    const box: Rect = [Infinity, Infinity, -Infinity, -Infinity];
    for (let k = 0; k + 1 < points.length; k += 2) {
      box[0] = Math.min(box[0], points[k]! - pad);
      box[1] = Math.min(box[1], points[k + 1]! - pad);
      box[2] = Math.max(box[2], points[k]! + pad);
      box[3] = Math.max(box[3], points[k + 1]! + pad);
    }
    if (!meetsRect(own, box)) rect = box;
  }
  return subtype === 'Line'
    ? [rect[0] - width, rect[1] - width, rect[2] + width, rect[3] + width]
    : rect;
}

/** Comments pdf.js draws from their own points when they have no appearance stream. */
const DRAWN_FROM_POINTS = new Set(['Line', 'Polygon', 'PolyLine', 'Ink']);
/** Text markup pdf.js draws at its /QuadPoints when it has no appearance stream. */
const QUAD_DRAWN = new Set(['Highlight', 'Underline', 'Squiggly', 'StrikeOut']);

/** Every annotation's rect, user space (see `pageAnnotations`). */
export function allAnnotationRects(page: PDFPage): Rect[] | 'unreadable' {
  const all = pageAnnotations(page);
  return all === 'unreadable' ? all : all.map((a) => a.rect);
}

/**
 * The annotations a text-only redaction takes off a page (ADR 0009, amendment 1): links and
 * standalone comments whose rect touches a box. Anything else there, or one tied to other
 * objects as part of a thread or of the form, locks the text-only way: the page then needs the
 * picture way, which takes every annotation of the page.
 */
export interface AnnotationPlan {
  /** Entries of the page's /Annots to remove. */
  annots: PageAnnotation[];
  /** Why the text-only way can't take them: null when it can. */
  locked: AnnotationLock | null;
}

export type AnnotationLock =
  /** /Annots or an entry in it can't be read. */
  | 'unreadable'
  /** The annotation, or the page's /Annots array, is also on another page. */
  | 'shared'
  /** A form field or widget, or anything with field keys or a field /Parent. */
  | 'field'
  /** A pop-up note, a reply, or a comment that has either or that anything names as one. */
  | 'thread'
  /** Another kind of annotation (an attachment, media...), or one whose /Subtype isn't a name. */
  | 'kind';

/** Keys only form fields and widgets have (a comment's /T is its author, so not /T). */
const FIELD_KEYS = [
  'FT',
  'V',
  'DV',
  'Ff',
  'Opt',
  'Kids',
  'MK',
  'RV',
  'TU',
  'TM',
  'MaxLen',
  'Lock',
  'SV',
];
const THREAD_KEYS = ['IRT', 'Parent', 'Popup'];
/** What the text-only way takes off: links, and comments that are not pop-ups. */
const REMOVABLE = new Set(['Link', ...[...COMMENTS].filter((s) => s !== 'Popup')]);
/** Nodes walked in one pass over the file; past it the op refuses. */
const MAX_WALK = 5_000_000;
const MAX_FIELD_DEPTH = 64;

/** What deciding a plan needs to know about the rest of the file, worked out once per page. */
export interface AnnotationContext {
  /** Refs listed in the /Annots of every other page. */
  refs: Set<string>;
  /** Whether another page shares this page's /Annots array. */
  array: boolean;
  /** Every ref any object names by /IRT, /Parent or /Popup; null past the walk's bound. */
  targets: Set<string> | null;
  /**
   * This page's annotations that something names from a place other than those the sweep is
   * meant to cut (`expectedRef`): an optional content group list, say, where cutting the
   * reference would change what a kept annotation shows (review 6, B3).
   */
  stray: Set<string>;
}

/**
 * Whether a reference to a removed annotation may be where it is, to be cut by
 * `removeAnnotations`: under `key` of the dictionary `holder` (directly, or in the array that
 * key holds). Only in its role (review 7): a page's /Annots; a structure element's /K and an
 * object reference's /Obj; the document form's /Fields and /CO; a Movie action's /Annotation,
 * a Rendition action's /AN and a Hide action's /T. Not a SubmitForm or ResetForm action's
 * /Fields: cutting the annotation there leaves `/Fields []`, which a viewer may read as every
 * field (review 7), so the annotation stays and the box is refused. Anywhere else (a resource
 * name, a name tree, an optional content list) is stray.
 */
function expectedRef(key: string, holder: PDFDict | null, acroForm: PDFDict | null): boolean {
  if (holder === null) return false;
  const type = holder.get(PDFName.of('Type'));
  const s = holder.get(PDFName.of('S'));
  switch (key) {
    case 'Annots':
      return type === PDFName.of('Page');
    case 'K':
      return (
        type === PDFName.of('StructElem') ||
        (type === undefined && s instanceof PDFName && holder.has(PDFName.of('P')))
      );
    case 'Obj':
      return type === undefined || type === PDFName.of('OBJR');
    case 'Fields':
    case 'CO':
      return holder === acroForm;
    case 'Annotation':
      return s === PDFName.of('Movie');
    case 'AN':
      return s === PDFName.of('Rendition');
    case 'T':
      return s === PDFName.of('Hide');
    default:
      return false;
  }
}

export function annotationContext(doc: PDFDocument, page: PDFPage): AnnotationContext {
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
  const own = new Set<string>();
  const ownList = ctx.lookup(mine);
  if (ownList instanceof PDFArray) {
    for (const e of ownList.asArray()) if (e instanceof PDFRef) own.add(String(e));
  }
  const stray = new Set<string>();
  const form = ctx.lookup(doc.catalog.get(PDFName.of('AcroForm')));
  const acroForm = form instanceof PDFDict ? form : null;
  // An indirect array is walked on its own: its references count where it is named, and are
  // expected only if every place naming it is.
  const arrayPlaces = new Map<string, boolean>();
  const inArray = new Map<string, Set<string>>();
  const named = (v: PDFRef, key: string, holder: PDFDict | null) => {
    if (!(ctx.lookup(v) instanceof PDFArray)) return;
    const fine = expectedRef(key, holder, acroForm);
    arrayPlaces.set(String(v), (arrayPlaces.get(String(v)) ?? true) && fine);
  };
  let targets: Set<string> | null = new Set<string>();
  let steps = 0;
  outer: for (const [ref, top] of ctx.enumerateIndirectObjects()) {
    // Each entry: an object, the key it is under and the dictionary holding that key (an
    // indirect array: null, decided below; nested arrays keep their outer array's place).
    const stack: [PDFObject, string, PDFDict | null, boolean][] = [
      [top instanceof PDFStream ? top.dict : top, '', null, top instanceof PDFArray],
    ];
    while (stack.length > 0) {
      if (++steps > MAX_WALK) {
        targets = null;
        break outer;
      }
      const [o, under, holder, loose] = stack.pop()!;
      if (o instanceof PDFArray) {
        for (const e of o.asArray()) {
          if (e instanceof PDFRef) {
            if (!loose) named(e, under, holder);
            if (!own.has(String(e))) continue;
            if (loose) {
              const set = inArray.get(String(ref)) ?? new Set<string>();
              set.add(String(e));
              inArray.set(String(ref), set);
            } else if (!expectedRef(under, holder, acroForm)) stray.add(String(e));
          } else if (e instanceof PDFDict) {
            stack.push([e, '', null, false]);
          } else if (e instanceof PDFArray) {
            // An array inside a loose array: as loose (its references count as the outer's).
            stack.push([e, under, holder, loose]);
          }
        }
      } else if (o instanceof PDFDict) {
        for (const [k, v] of o.entries()) {
          const key = k.decodeText();
          if (v instanceof PDFRef) {
            named(v, key, o);
            if (THREAD_KEYS.includes(key)) targets.add(String(v));
            else if (own.has(String(v)) && !expectedRef(key, o, acroForm)) stray.add(String(v));
          } else if (v instanceof PDFDict) stack.push([v, key, o, false]);
          else if (v instanceof PDFArray) stack.push([v, key, o, false]);
        }
      }
    }
  }
  for (const [ref, annots] of inArray) {
    if (arrayPlaces.get(ref) !== true) for (const a of annots) stray.add(a);
  }
  return { refs, array, targets, stray };
}

/** Why the text-only way can't take this annotation off its page, or null. */
export function lockOf(
  doc: PDFDocument,
  a: PageAnnotation,
  c: AnnotationContext,
): AnnotationLock | null {
  const has = (k: string) => a.dict.has(PDFName.of(k));
  const parent = doc.context.lookup(a.dict.get(PDFName.of('Parent')));
  const annotLike = (d: PDFDict) => d.has(PDFName.of('Subtype')) || d.has(PDFName.of('Rect'));
  if (a.subtype === 'Widget' || FIELD_KEYS.some(has)) return 'field';
  if (parent instanceof PDFDict && !annotLike(parent)) return 'field';
  if (THREAD_KEYS.some(has)) return 'thread';
  if (c.targets === null || (a.ref && c.targets.has(String(a.ref)))) return 'thread';
  if (!(a.dict.get(PDFName.of('Subtype')) instanceof PDFName) || !REMOVABLE.has(a.subtype)) {
    return 'kind';
  }
  // Also something else (an optional content group, say): review 6, B3.
  const type = a.dict.get(PDFName.of('Type'));
  if (type !== undefined && type !== PDFName.of('Annot')) return 'kind';
  if (c.array || (a.ref && (c.refs.has(String(a.ref)) || c.stray.has(String(a.ref))))) {
    return 'shared';
  }
  return null;
}

/** What a text-only redaction with these boxes (user space, padded already) takes off a page. */
export function annotationsUnder(
  doc: PDFDocument,
  page: PDFPage,
  areas: Rect[],
  /** `annotationContext(doc, page)`, when the caller already has it. */
  known?: AnnotationContext,
): AnnotationPlan {
  const all = pageAnnotations(page);
  if (all === 'unreadable') return { annots: [], locked: 'unreadable' };
  const annots = all.filter((a) => areas.some((r) => overlaps(a.rect, r)));
  if (annots.length === 0) return { annots, locked: null };
  const c = known ?? annotationContext(doc, page);
  let locked: AnnotationLock | null = null;
  for (const a of annots) locked ??= lockOf(doc, a, c);
  return { annots, locked };
}

/** What taking annotations off a page leaves to check after saving. */
export interface AnnotationRemoval {
  page: number;
  /** User space, padded: no annotation of the saved page may touch one. */
  areas: Rect[];
  /** The removed annotations and the object references to them: none may stay. */
  gone: string[];
  /**
   * Checked without the op's lists: every string and stream that, before saving, only the
   * removed annotations (and the descriptions taken from structure elements pointing at them)
   * held, by value. None may be anywhere in the saved file.
   */
  exclusive: Set<string>;
  /** Values held by form fields no page shows, before: after, there may be no others. */
  orphansBefore: Set<string>;
  /** The page's annotations and the thread links each had: a kept one may lose none. */
  links: Map<string, string[]>;
}

/**
 * Objects holding a field value (/V or /DV), indirect or written inside another object, that
 * no page shows: not listed in a page's /Annots, and with no /Kids descendant that is. Past the
 * bound, everything counts (so a later comparison can't pass by running out).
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
  const shown = (d: PDFDict, key: string): boolean => {
    if (listed.has(key)) return true;
    const stack: [PDFObject | undefined, number][] = [[d.get(PDFName.of('Kids')), 0]];
    const seen = new Set<string>([key]);
    while (stack.length > 0) {
      if (++steps > MAX_WALK) return false;
      const [kids, depth] = stack.pop()!;
      const arr = ctx.lookup(kids);
      if (!(arr instanceof PDFArray) || depth > MAX_FIELD_DEPTH) continue;
      for (const k of arr.asArray()) {
        if (!(k instanceof PDFRef) || seen.has(String(k))) continue;
        seen.add(String(k));
        if (listed.has(String(k))) return true;
        const kid = ctx.lookup(k);
        if (kid instanceof PDFDict) stack.push([kid.get(PDFName.of('Kids')), depth + 1]);
      }
    }
    return false;
  };
  for (const [ref, top] of ctx.enumerateIndirectObjects()) {
    // The object itself, and dictionaries written inside it (a field in an /Annots array).
    const stack: [PDFObject, string][] = [[top instanceof PDFStream ? top.dict : top, String(ref)]];
    let n = 0;
    while (stack.length > 0) {
      if (++steps > MAX_WALK) {
        out.add(`${String(ref)} (bound)`);
        break;
      }
      const [o, key] = stack.pop()!;
      if (o instanceof PDFDict) {
        if ((o.has(PDFName.of('V')) || o.has(PDFName.of('DV'))) && !shown(o, key)) out.add(key);
        for (const [k, v] of o.entries()) {
          if (v instanceof PDFDict || v instanceof PDFArray)
            stack.push([v, `${String(ref)}/${k.decodeText()}#${n++}`]);
        }
      } else if (o instanceof PDFArray) {
        for (const v of o.asArray()) {
          if (v instanceof PDFDict || v instanceof PDFArray)
            stack.push([v, `${String(ref)}[]#${n++}`]);
        }
      }
    }
  }
  return out;
}

/** A short fingerprint of some bytes (two FNV-1a hashes and the length). */
function fingerprint(b: Uint8Array): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < b.length; i++) {
    h1 = Math.imul(h1 ^ b[i]!, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ b[i]!, 0x5bd1e995) >>> 0;
  }
  return `${b.length}:${h1.toString(16)}:${h2.toString(16)}`;
}

const DECODE_BUDGET = 8 * 1024 * 1024;

/** The values (strings, streams raw and decoded) an object holds directly, into `into`. */
function valuesOf(ctx: PDFDocument['context'], o: PDFObject, into: Set<string>): void {
  if (o instanceof PDFString || o instanceof PDFHexString) {
    // By text, so the same words written another way (hex, UTF-16) still match.
    into.add(`s:${fingerprint(new TextEncoder().encode(o.decodeText()))}`);
  } else if (o instanceof PDFStream) {
    if (o instanceof PDFRawStream) into.add(`r:${fingerprint(o.contents)}`);
    const d = decodeStream(ctx, o, DECODE_BUDGET);
    if (typeof d !== 'string') into.add(`d:${fingerprint(d)}`);
  }
}

/**
 * Every value reachable from `roots`, following references (past `stop`, which ends a branch).
 * Throws `too_large` past the bound.
 */
function reachValues(
  doc: PDFDocument,
  roots: PDFObject[],
  stop: (o: PDFObject) => boolean,
): Set<string> {
  const ctx = doc.context;
  const out = new Set<string>();
  const seen = new Set<string>();
  const stack = [...roots];
  let steps = 0;
  while (stack.length > 0) {
    if (++steps > MAX_WALK) {
      throw new PdfToolsError(
        'too_large',
        'This PDF is too complex to remove the links or comments under a redaction box safely.',
      );
    }
    let o = stack.pop()!;
    if (stop(o)) continue;
    if (o instanceof PDFRef) {
      if (seen.has(String(o))) continue;
      seen.add(String(o));
      const t = ctx.lookup(o);
      if (t === undefined || stop(t)) continue;
      o = t;
    }
    valuesOf(ctx, o, out);
    if (o instanceof PDFStream) stack.push(...o.dict.values());
    else if (o instanceof PDFDict) stack.push(...o.values());
    else if (o instanceof PDFArray) stack.push(...o.asArray());
  }
  return out;
}

/** Descriptions a structure element gives what it tags (a link's address, often). */
const DESCRIPTIONS = ['Alt', 'ActualText', 'E', 'T'];

/**
 * Take a plan's annotations off the page and every other reference to them out of the file (a
 * structure element's object reference, with the descriptions that element gives them; an
 * action naming them; a destination...), so nothing keeps them, or what they hold, reachable.
 * The sweep before saving then drops them and whatever only they reached.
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
    exclusive: new Set(),
    orphansBefore: new Set(),
    links,
  };
  if (plan.annots.length === 0) return result;
  if (plan.locked) throw new PdfToolsError('internal', 'An annotation plan was locked.');
  result.orphansBefore = orphanFieldValues(doc);
  // What the removed annotations hold (not going into pages: /P names the page).
  const held = reachValues(
    doc,
    plan.annots.map((a) => a.ref ?? a.dict),
    (o) => o instanceof PDFDict && pageNode(o),
  );

  const list = ctx.lookup(page.node.get(PDFName.of('Annots')));
  if (!(list instanceof PDFArray)) throw new PdfToolsError('internal', 'Annotations moved.');
  const drop = new Set(plan.annots.map((a) => a.index));
  for (let i = list.size() - 1; i >= 0; i--) if (drop.has(i)) list.remove(i);
  // An emptied /Annots stays, empty: deleting it would let the page inherit an ancestor's
  // (pdf.js reads /Annots as inheritable; the first gate refuses files that have one, B1).

  const dead = new Set(plan.annots.flatMap((a) => (a.ref ? [String(a.ref)] : [])));
  const isObjr = (d: PDFDict) => {
    const obj = d.get(PDFName.of('Obj'));
    return obj instanceof PDFRef && dead.has(String(obj));
  };
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict && isObjr(obj)) dead.add(String(ref));
  }
  const isDead = (v: PDFObject | undefined) =>
    (v instanceof PDFRef && dead.has(String(v))) || (v instanceof PDFDict && isObjr(v));
  /** Whether a structure element tags a removed annotation (through an object reference). */
  const tagsDead = (d: PDFDict) => {
    const k = d.get(PDFName.of('K'));
    if (isDead(k)) return true;
    const arr = ctx.lookup(k);
    return arr instanceof PDFArray && arr.asArray().some((e) => isDead(e));
  };
  let steps = 0;
  const step = () => {
    if (++steps > MAX_WALK) {
      throw new PdfToolsError(
        'too_large',
        'This PDF is too complex to remove the links or comments under a redaction box safely.',
      );
    }
  };
  // The elements that describe a removed annotation, found before anything changes (cutting an
  // object reference out of an indirect /K array first would hide the element). Two routes:
  // an object reference in its /K, and the annotation's /StructParent key in the /ParentTree.
  const describers = new Set<PDFDict>();
  for (const [, top] of ctx.enumerateIndirectObjects()) {
    const stack: PDFObject[] = [top instanceof PDFStream ? top.dict : top];
    while (stack.length > 0) {
      step();
      const o = stack.pop()!;
      if (o instanceof PDFDict) {
        if (tagsDead(o)) describers.add(o);
        for (const [, v] of o.entries()) {
          if (v instanceof PDFDict || v instanceof PDFArray) stack.push(v);
        }
      } else if (o instanceof PDFArray) {
        for (const e of o.asArray())
          if (e instanceof PDFDict || e instanceof PDFArray) stack.push(e);
      }
    }
  }
  for (const e of parentTreeElements(doc, plan.annots, step)) describers.add(e);
  for (const o of describers) {
    // The element described the annotation: its words go with it (they count as held).
    for (const key of DESCRIPTIONS) {
      const v = ctx.lookup(o.get(PDFName.of(key)));
      if (v === undefined) continue;
      valuesOf(ctx, v, held);
      o.delete(PDFName.of(key));
    }
  }
  for (const [ref, top] of ctx.enumerateIndirectObjects()) {
    if (dead.has(String(ref))) continue;
    const stack: PDFObject[] = [top instanceof PDFStream ? top.dict : top];
    while (stack.length > 0) {
      step();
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
  // What the rest of the file still holds once they are cut loose: those values may stay.
  const t = ctx.trailerInfo;
  const kept = reachValues(
    doc,
    [t.Root, t.Info, t.Encrypt, t.ID].filter((v): v is PDFObject => v !== undefined),
    (o) => o instanceof PDFRef && dead.has(String(o)),
  );
  for (const v of held) if (!kept.has(v)) result.exclusive.add(v);
  result.gone = [...dead];
  return result;
}

/**
 * The structure elements the /ParentTree gives for the annotations' /StructParent keys (how a
 * reader finds a link's element, with or without an object reference in its /K).
 */
function parentTreeElements(
  doc: PDFDocument,
  annots: AnnotationPlan['annots'],
  step: () => void,
): PDFDict[] {
  const ctx = doc.context;
  const keys = new Set<number>();
  for (const a of annots) {
    const k = ctx.lookup(a.dict.get(PDFName.of('StructParent')));
    if (k instanceof PDFNumber) keys.add(k.asNumber());
  }
  const out: PDFDict[] = [];
  if (keys.size === 0) return out;
  const root = ctx.lookup(doc.catalog.get(PDFName.of('StructTreeRoot')));
  if (!(root instanceof PDFDict)) return out;
  const trees: PDFObject[] = [];
  const tree = root.get(PDFName.of('ParentTree'));
  if (tree) trees.push(tree);
  const seen = new Set<string>();
  while (trees.length > 0) {
    step();
    const t = trees.pop()!;
    if (t instanceof PDFRef) {
      if (seen.has(String(t))) continue;
      seen.add(String(t));
    }
    const d = ctx.lookup(t);
    if (!(d instanceof PDFDict)) continue;
    const kids = ctx.lookup(d.get(PDFName.of('Kids')));
    if (kids instanceof PDFArray) trees.push(...kids.asArray());
    const nums = ctx.lookup(d.get(PDFName.of('Nums')));
    if (!(nums instanceof PDFArray)) continue;
    for (let i = 0; i + 1 < nums.size(); i += 2) {
      step();
      const key = ctx.lookup(nums.get(i));
      if (!(key instanceof PDFNumber) || !keys.has(key.asNumber())) continue;
      const e = ctx.lookup(nums.get(i + 1));
      if (e instanceof PDFDict) out.push(e);
    }
  }
  return out;
}

/** After saving: no annotation of the page touches a box, and nothing removed is in the file. */
export function verifyAnnotationsGone(out: PDFDocument, r: AnnotationRemoval): void {
  const fail = (why: string) => {
    throw new PdfToolsError(
      'internal',
      `A redaction could not be verified (${why}), so no file was made.`,
    );
  };
  const ctx = out.context;
  const page = out.getPages()[r.page];
  if (!page) return fail('a page is missing');
  const rects = allAnnotationRects(page);
  if (rects === 'unreadable') fail('the page’s annotations can’t be read');
  else if (rects.some((a) => r.areas.some((b) => overlaps(a, b)))) {
    fail('a link or comment is still under a box');
  }
  for (const key of r.gone) {
    const [num, gen] = key.split(' ').map(Number);
    if (ctx.lookup(PDFRef.of(num!, gen!)) !== undefined) {
      fail('a link or comment that was under a box is still in the file');
    }
  }
  // Independent of the lists above: nothing only the removed annotations held is anywhere in
  // the file, by value; no form field value is newly left with nothing showing it; and no
  // annotation kept on the page lost a thread link.
  if (r.exclusive.size > 0) {
    let steps = 0;
    for (const [, top] of ctx.enumerateIndirectObjects()) {
      const stack: PDFObject[] = [top];
      while (stack.length > 0) {
        if (++steps > MAX_WALK) fail('the file is too complex to check');
        const o = stack.pop()!;
        const found = new Set<string>();
        valuesOf(ctx, o, found);
        for (const v of found)
          if (r.exclusive.has(v)) fail('what a removed link or comment held is still in the file');
        if (o instanceof PDFStream) stack.push(...o.dict.values());
        else if (o instanceof PDFDict) stack.push(...o.values());
        else if (o instanceof PDFArray) stack.push(...o.asArray());
      }
    }
  }
  for (const key of orphanFieldValues(out)) {
    if (!r.orphansBefore.has(key)) fail('a form field’s value was left behind in the file');
  }
  for (const [key, had] of r.links) {
    const [num, gen] = key.split(' ').map(Number);
    const kept = ctx.lookup(PDFRef.of(num!, gen!));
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
function dropFields(doc: PDFDocument, gone: Set<string>): Set<string> {
  const ctx = doc.context;
  const removed = new Set<string>();
  const acro = ctx.lookup(doc.catalog.get(PDFName.of('AcroForm')));
  if (acro === undefined) return removed;
  const fail = () => {
    throw new PdfToolsError(
      'invalid_input',
      'This file’s form can’t be read, so its page can’t be turned into a picture safely.',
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
  /** Everything the old page's resources reached, and the holders among it (kept, emptied). */
  oldReach: string[];
  holders: string[];
  /** Other pages (indices) that reach a resources dictionary the pruning changed. */
  shared: number[];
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

/** The resource kind each content operator names (`cs`/`CS` and inline images: colour spaces). */
const NAMED: Record<string, string> = {
  Do: 'XObject',
  Tf: 'Font',
  gs: 'ExtGState',
  sh: 'Shading',
  scn: 'Pattern',
  SCN: 'Pattern',
  cs: 'ColorSpace',
  CS: 'ColorSpace',
  BDC: 'Properties',
  DP: 'Properties',
};
const DEVICE = new Set(['DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'G', 'RGB', 'CMYK', 'Pattern']);
/** Colour space family names: inside a colour space array, any other name is a resource. */
const FAMILY = new Set([
  ...DEVICE,
  'CalGray',
  'CalRGB',
  'Lab',
  'ICCBased',
  'Indexed',
  'I',
  'Separation',
  'DeviceN',
]);

/** A stream drawn as content: a form (or one without /Subtype but with /BBox), a tiling pattern. */
function drawsContent(ctx: PDFDocument['context'], v: PDFObject | undefined): v is PDFStream {
  if (!(v instanceof PDFStream)) return false;
  const sub = v.dict.get(PDFName.of('Subtype'));
  const subtype = sub instanceof PDFName ? sub.decodeText() : undefined;
  const pattern = ctx.lookup(v.dict.get(PDFName.of('PatternType')));
  return (
    subtype === 'Form' ||
    (subtype === undefined && v.dict.has(PDFName.of('BBox'))) ||
    (pattern instanceof PDFNumber && pattern.asNumber() === 1)
  );
}

/** An annotation (a widget merged with its field included): drawn only as a page's. */
function annotation(d: PDFDict): boolean {
  const type = d.get(PDFName.of('Type'));
  if (type instanceof PDFName && type.decodeText() === 'Annot') return true;
  const sub = d.get(PDFName.of('Subtype'));
  if (sub instanceof PDFName && sub.decodeText() === 'Widget') return true;
  return d.has(PDFName.of('Rect')) && (d.has(PDFName.of('AP')) || d.has(PDFName.of('Subtype')));
}

/**
 * What some pages draw, found by reading their content the way a viewer draws it, not by what
 * their resources reach: a shared resources dictionary (LibreOffice gives one to every page and
 * every transparency group) names other pages' images and forms, and naming is not drawing.
 */
class Drawing {
  /** Objects drawn, and the holders that must stay for them (resources dictionaries). */
  readonly refs = new Set<string>();
  /** Per resource sub-dictionary, the names drawn from it (direct values have no reference). */
  readonly names = new Map<PDFDict, Set<string>>();
  /** What content that can't be read might draw: everything its resources reach. */
  readonly maybe = new Set<string>();
  /** The resources dictionaries readable content was drawn with. */
  readonly resources = new Set<PDFDict>();
  private readonly walked = new Set<string>();
  private readonly spaces = new Set<string>();
  /** Form default resources (/DR) met anywhere, and the default appearances (/DA) met. */
  private readonly defaults = new Set<PDFDict>();
  private readonly appearances: Uint8Array[] = [];
  private readonly resIds = new Map<PDFDict, number>();
  private steps = 0;
  private readonly doc: PDFDocument;
  constructor(doc: PDFDocument) {
    this.doc = doc;
  }

  private tick(): void {
    if (++this.steps > 2_000_000) {
      throw new PdfToolsError(
        'invalid_input',
        'This file’s pages share too many parts to tell what each page draws, so this page can’t be turned into a picture safely.',
      );
    }
  }
  private resId(res: PDFDict | undefined): number {
    if (!res) return 0;
    let id = this.resIds.get(res);
    if (id === undefined) this.resIds.set(res, (id = this.resIds.size + 1));
    return id;
  }
  /** Keep a resources dictionary (and its sub-dictionaries) as a holder, not what it names. */
  private holder(raw: PDFObject | undefined): void {
    if (raw instanceof PDFRef) this.refs.add(String(raw));
    const d = this.doc.context.lookup(raw);
    if (d instanceof PDFDict) {
      for (const v of d.values()) if (v instanceof PDFRef) this.refs.add(String(v));
    }
  }
  /** Content that can't be read: whatever its resources reach may be drawn. */
  private unsure(res: PDFDict | undefined): void {
    if (res) reach(this.doc, res.values(), this.maybe);
  }

  /**
   * Content drawn with `res`: each resource an operator names, followed into what it draws.
   * With `fontsOnly` (a field's default appearance), only fonts set with `Tf` count: a viewer
   * uses /DA for its font and colour, and draws nothing else it names.
   */
  content(data: Uint8Array | null, res: PDFDict | undefined, fontsOnly = false): void {
    if (data === null) return this.unsure(res);
    if (res) this.resources.add(res);
    const ctx = this.doc.context;
    const named = (kind: string, name: string) => {
      const sub = ctx.lookup(res?.get(PDFName.of(kind)));
      if (!(sub instanceof PDFDict)) return;
      const set = this.names.get(sub) ?? new Set<string>();
      set.add(name);
      this.names.set(sub, set);
      this.object(sub.get(PDFName.of(name)), res);
      if (kind === 'ColorSpace') this.spaceNames(sub.get(PDFName.of(name)), res);
    };
    const tok = new Tokenizer(data);
    const operands: Token[] = [];
    const nameAt = (i: number) => {
      const t = operands[operands.length - i];
      return t?.type === 'name' ? t.value : undefined;
    };
    try {
      for (let t = tok.next(), steps = 0; t; t = tok.next()) {
        if (++steps > CONTENT_LIMITS.tokens) return this.unsure(res);
        this.tick();
        if (t.type === 'junk' || (t.type === 'name' && t.cut)) return this.unsure(res);
        if (t.type === 'inlineImage') {
          if (fontsOnly) continue;
          if (!t.certain) return this.unsure(res);
          // BI <key value>* ID: a named colour space is a resource.
          const head = new Tokenizer(data.subarray(t.start + 2, t.end));
          let key: string | undefined;
          for (let u = head.next(); u && !(u.type === 'op' && u.value === 'ID'); u = head.next()) {
            if (key === undefined) {
              key = u.type === 'name' ? u.value : '';
              continue;
            }
            if (key === 'CS' || key === 'ColorSpace') {
              if (u.type === 'name' && !DEVICE.has(u.value)) named('ColorSpace', u.value);
              // An array ([/I /CS0 1 <...>]): every name in it that is no family is a resource.
              if (u.type === 'arrayStart') {
                for (let depth = 1, w = head.next(); w && depth > 0; w = head.next()) {
                  if (w.type === 'arrayStart') depth++;
                  else if (w.type === 'arrayEnd') depth--;
                  else if (w.type === 'name' && !FAMILY.has(w.value)) named('ColorSpace', w.value);
                  else if (w.type === 'junk' || (w.type === 'name' && w.cut)) {
                    return this.unsure(res);
                  }
                }
              }
            }
            key = undefined;
          }
          continue;
        }
        if (t.type !== 'op') {
          operands.push(t);
          continue;
        }
        const kind = NAMED[t.value];
        const n = t.value === 'Tf' ? nameAt(2) : nameAt(1);
        if (fontsOnly && t.value !== 'Tf') {
          operands.length = 0;
          continue;
        }
        if (kind && n !== undefined && !(kind === 'ColorSpace' && DEVICE.has(n))) named(kind, n);
        operands.length = 0;
      }
    } catch {
      this.unsure(res);
    }
  }

  /**
   * The names inside a colour space drawn with `res`, at any depth (an Indexed base, a Pattern's
   * underlying space, a Separation or DeviceN alternate, a DeviceN attribute's spaces): pdf.js
   * looks each up in the resources' /ColorSpace, so each is drawn from there too.
   */
  private spaceNames(o: PDFObject | undefined, res: PDFDict | undefined): void {
    const ctx = this.doc.context;
    const cs = ctx.lookup(res?.get(PDFName.of('ColorSpace')));
    const stack: PDFObject[] = o === undefined ? [] : [o];
    const seen = new Set<PDFObject>();
    while (stack.length > 0) {
      this.tick();
      let v = stack.pop()!;
      if (v instanceof PDFRef) v = ctx.lookup(v) ?? v;
      if (seen.has(v)) continue;
      seen.add(v);
      if (v instanceof PDFName) {
        const n = v.decodeText();
        if (FAMILY.has(n) || !(cs instanceof PDFDict)) continue;
        const key = `${this.resId(res)}|${n}`;
        if (this.spaces.has(key)) continue;
        this.spaces.add(key);
        const set = this.names.get(cs) ?? new Set<string>();
        set.add(n);
        this.names.set(cs, set);
        const value = cs.get(PDFName.of(n));
        this.object(value, res);
        if (value !== undefined) stack.push(value);
      } else if (v instanceof PDFArray) stack.push(...v.asArray());
      else if (v instanceof PDFDict) stack.push(...v.values());
      else if (v instanceof PDFStream) stack.push(...v.dict.values());
    }
  }

  /**
   * The rest of the file: the catalog's entries other than the page tree (bookmarks, names,
   * optional content, the form...). What they link to stays, but an annotation is drawn only as
   * some page's (a form field's widget is in /Fields too, and its appearance may use a shared
   * resources dictionary: review of #66), a form reached here is read as content, and /DR (the
   * form's default resources, which LibreOffice makes the pages' shared dictionary) is a
   * holder: the fonts its fields' default appearances name are drawn from it, nothing else.
   */
  rest(): void {
    const ctx = this.doc.context;
    const stack: PDFObject[] = this.doc.catalog
      .entries()
      .flatMap(([k, v]) => (k.decodeText() === 'Pages' ? [] : [v]));
    const seen = new Set<string>();
    while (stack.length > 0) {
      this.tick();
      let v = stack.pop()!;
      if (v instanceof PDFRef) {
        const key = String(v);
        if (seen.has(key)) continue;
        seen.add(key);
        const next = ctx.lookup(v);
        if (next instanceof PDFDict && pageNode(next)) continue;
        this.refs.add(key);
        if (next === undefined) continue;
        if (drawsContent(ctx, next)) {
          this.object(v, undefined);
          continue;
        }
        v = next;
      }
      if (v instanceof PDFArray) {
        stack.push(...v.asArray());
        continue;
      }
      const dict = v instanceof PDFStream ? v.dict : v instanceof PDFDict ? v : undefined;
      if (!dict || pageNode(dict)) continue;
      this.appearance(dict);
      if (annotation(dict)) continue;
      for (const [k, x] of dict.entries()) {
        const key = k.decodeText();
        if (key === 'DR') {
          this.defaultResources(x);
          continue;
        }
        if (key === 'Resources') {
          this.holder(x);
          continue;
        }
        stack.push(x);
      }
    }
  }

  /** Note a dictionary's default appearance (/DA), if it has one. */
  private appearance(dict: PDFDict): void {
    const da = dict.get(PDFName.of('DA'));
    if (da instanceof PDFString || da instanceof PDFHexString) {
      this.appearances.push(new Uint8Array(da.asBytes()));
    }
  }

  /** A /DR (the form's, a field's or a widget's): a holder, whose fonts /DA strings may name. */
  private defaultResources(raw: PDFObject | undefined): void {
    this.holder(raw);
    const d = this.doc.context.lookup(raw);
    if (d instanceof PDFDict) this.defaults.add(d);
  }

  /**
   * Once everything is read: every default appearance met (in the form, its fields, any
   * page's widgets, inherited from a parent field or not) is read against every /DR met, for
   * its fonts only. A widget's /DA may use the form's /DR whether it is listed in /Fields or
   * not, and a viewer draws a field with /NeedAppearances from it (review 3 of #66).
   */
  finish(): void {
    for (const d of this.defaults) {
      // Pruned like any resources dictionary that was drawn with.
      this.resources.add(d);
      for (const a of this.appearances) this.content(a, d, true);
    }
  }

  /**
   * An object something drawn uses. A form (or a Type 3 font's glyphs, a tiling pattern) is
   * read as content with its own resources, or `res` when it has none (it borrows them); a
   * /Resources reached any other way is a holder only. Everything else it reaches is drawn.
   */
  object(o: PDFObject | undefined, outer: PDFDict | undefined): void {
    const ctx = this.doc.context;
    // Each object with the resources it is drawn with: a form's own, inside it.
    const stack: [PDFObject, PDFDict | undefined][] = o === undefined ? [] : [[o, outer]];
    while (stack.length > 0) {
      this.tick();
      const top = stack.pop()!;
      let v = top[0];
      const res = top[1];
      if (v instanceof PDFRef) {
        const next = ctx.lookup(v);
        if (next instanceof PDFDict && pageNode(next)) continue;
        this.refs.add(String(v));
        // What draws content is read once per resources it may borrow; anything else once.
        const d =
          next instanceof PDFStream ? next.dict : next instanceof PDFDict ? next : undefined;
        const st = d?.get(PDFName.of('Subtype'));
        const borrows =
          d !== undefined &&
          !d.has(PDFName.of('Resources')) &&
          (next instanceof PDFStream || (st instanceof PDFName && st.decodeText() === 'Type3'));
        const key = borrows ? `${String(v)}|${this.resId(res)}` : String(v);
        if (this.walked.has(key)) continue;
        this.walked.add(key);
        if (next === undefined) continue;
        v = next;
      }
      if (v instanceof PDFArray) {
        for (const x of v.asArray()) stack.push([x, res]);
        continue;
      }
      const dict = v instanceof PDFStream ? v.dict : v instanceof PDFDict ? v : undefined;
      if (!dict || pageNode(dict)) continue;
      const sub = dict.get(PDFName.of('Subtype'));
      const subtype = sub instanceof PDFName ? sub.decodeText() : undefined;
      const content = drawsContent(ctx, v);
      this.appearance(dict);
      const own = ctx.lookup(dict.get(PDFName.of('Resources')));
      const inner = own instanceof PDFDict ? own : res;
      if (content) {
        this.holder(dict.get(PDFName.of('Resources')));
        this.content(streamBytes(this.doc, v as PDFStream), inner);
      }
      if (subtype === 'Type3') {
        this.holder(dict.get(PDFName.of('Resources')));
        const procs = ctx.lookup(dict.get(PDFName.of('CharProcs')));
        if (procs instanceof PDFDict) {
          for (const proc of procs.values()) {
            if (proc instanceof PDFRef) this.refs.add(String(proc));
            const s = ctx.lookup(proc);
            this.content(s instanceof PDFStream ? streamBytes(this.doc, s) : null, inner);
          }
        }
      }
      for (const [k, x] of dict.entries()) {
        const key = k.decodeText();
        if (key === 'Resources') {
          // Read above for what draws content; elsewhere kept whole.
          if (!content && subtype !== 'Type3') stack.push([x, inner]);
          continue;
        }
        // A widget's or a field's (its parent's) default resources: a holder, as the form's.
        if (key === 'DR') {
          this.defaultResources(x);
          continue;
        }
        if (subtype === 'Type3' && key === 'CharProcs') continue;
        // A colour space here (a shading's, a transparency group's) may name others.
        if (key === 'ColorSpace' || key === 'CS') this.spaceNames(x, inner);
        stack.push([x, inner]);
      }
    }
  }

  /** A page other than the one turned into a picture: its content, annotations and the rest. */
  page(other: PDFPage): void {
    const c = readContent(other);
    for (const r of c.refs) this.refs.add(String(r));
    const top = other.node.get(PDFName.of('Contents'));
    if (top instanceof PDFRef) this.refs.add(String(top));
    const res = other.node.Resources();
    this.holder(inheritedResources(this.doc, other));
    this.content(c.content, res);
    for (const [k, v] of other.node.entries()) {
      const key = k.decodeText();
      if (key === 'Resources' || key === 'Parent' || key === 'Contents') continue;
      // Annotations: an appearance is a form with its own resources (none: nothing borrowed).
      this.object(v, undefined);
    }
  }
}

/** The /Resources entry a page uses (its own, or the nearest page tree node's), as written. */
function inheritedResources(doc: PDFDocument, page: PDFPage): PDFObject | undefined {
  for (let node: PDFDict | undefined = page.node, depth = 0; node && depth < 64; depth++) {
    const raw = node.get(PDFName.of('Resources'));
    if (raw !== undefined) return raw;
    const parent: PDFObject | undefined = doc.context.lookup(node.get(PDFName.of('Parent')));
    node = parent instanceof PDFDict ? parent : undefined;
  }
  return undefined;
}

/** A stream's decoded bytes, or null when they can't be read. */
function streamBytes(doc: PDFDocument, s: PDFStream): Uint8Array | null {
  const bytes = decodeStream(doc.context, s, MAX_CONTENT_BYTES);
  return typeof bytes === 'string' ? null : bytes;
}

/**
 * Take out of the old page's resources (its own, a shared one, or one inherited from the page
 * tree) every entry no other page draws, so it goes from the file, and return the refs of what
 * those entries reached that must not stay. "Draws" is read from content: another page's
 * content and annotation appearances, each resource an operator names, and what forms, Type 3
 * glyphs and patterns draw in turn (review of #66: LibreOffice's shared dictionary names every
 * page's images and forms, and page 2's own transparency group reaches page 1's through it).
 * A name used otherwise (a marked-content tag) is not a use. What the rest of the file links to
 * outside the pages stays. When another page's content can't be read and might draw something
 * the old page drew, it refuses.
 */
function pruneResources(
  doc: PDFDocument,
  page: PDFPage,
): { leftovers: string[]; old: string[]; holders: string[]; shared: number[] } {
  const ctx = doc.context;
  // The page's resources, and every /Resources on its page tree nodes: one shadowed by the
  // page's own still stays in the file through the node, naming the old page's fonts and
  // images (pdf-lib copies the inherited dictionary into a page it draws on, as the Watermark
  // tool does, and leaves the node's).
  const raws: PDFObject[] = [];
  for (let node: PDFDict | undefined = page.node, depth = 0; node && depth < 64; depth++) {
    const raw = node.get(PDFName.of('Resources'));
    if (raw !== undefined) raws.push(raw);
    const parent: PDFObject | undefined = ctx.lookup(node.get(PDFName.of('Parent')));
    node = parent instanceof PDFDict ? parent : undefined;
  }
  const all = [
    ...new Set(raws.map((r) => ctx.lookup(r)).filter((d): d is PDFDict => d instanceof PDFDict)),
  ];
  if (all.length === 0) return { leftovers: [], old: [], holders: [], shared: [] };
  const kinds = (r: PDFDict) =>
    r.entries().flatMap(([, v]) => {
      const d = ctx.lookup(v);
      return d instanceof PDFDict ? [d] : [];
    });
  const subs = [...new Set(all.flatMap(kinds))];
  const changed = new Set<PDFDict>();
  // What the old page's entries reach (the dictionaries holding them excepted).
  const old = new Set<string>();
  for (const d of subs) reach(doc, d.values(), old);

  const drawn = new Drawing(doc);
  drawn.rest();
  for (const other of doc.getPages()) if (other.node !== page.node) drawn.page(other);
  drawn.finish();

  // Refuse when something of the old page would stay only because another page might draw it.
  for (const k of old) if (drawn.maybe.has(k) && !drawn.refs.has(k)) throw unsafeShare();
  for (const d of subs) {
    const names = drawn.names.get(d);
    for (const [k, v] of d.entries()) {
      if (names?.has(k.decodeText())) continue;
      if (v instanceof PDFRef && drawn.refs.has(String(v))) continue;
      d.delete(k);
      changed.add(d);
    }
  }
  // Other resources dictionaries naming something of the old page that nothing draws (pdf-lib
  // copies a page's inherited resources into it, so page 2 may name page 1's font): the name
  // goes, or it would keep the old page's part in the file. Only names of the old page's
  // objects, and only in dictionaries whose content was read.
  const own = new Set(subs);
  for (const res of drawn.resources) {
    for (const d of kinds(res)) {
      if (own.has(d)) continue;
      const names = drawn.names.get(d);
      for (const [k, v] of d.entries()) {
        if (!(v instanceof PDFRef) || !old.has(String(v)) || drawn.refs.has(String(v))) continue;
        if (names?.has(k.decodeText())) continue;
        d.delete(k);
        changed.add(d);
      }
    }
  }
  // The holders themselves are not leftovers: the resources dictionary (the page's own, or the
  // one it inherits from a page tree node) and its sub-dictionaries were emptied above of every
  // name no other page draws, and a page tree node or a form (LibreOffice gives its
  // transparency groups the page's /Resources) may still point at them. Only dictionaries the
  // loop above pruned count: any other object the page's resources reach (a stream or array
  // under some other key) is still a leftover.
  const holders = new Set<string>();
  for (const raw of raws) if (raw instanceof PDFRef) holders.add(String(raw));
  for (const res of all) {
    for (const [, v] of res.entries()) {
      if (v instanceof PDFRef && ctx.lookup(v) instanceof PDFDict) holders.add(String(v));
    }
  }
  return {
    leftovers: [...old].filter((k) => !drawn.refs.has(k) && !holders.has(k)),
    old: [...old],
    holders: [...holders],
    shared: sharing(doc, page, changed),
  };
}

/**
 * The other pages (indices) that reach a dictionary in `changed`, by plain reachability from
 * the page (its own entries, and the resources it inherits), not going into pages: what a
 * reading of their content might have missed and the pruning deleted could change how they
 * look, so the app compares them, drawn by pdf.js before and after.
 */
function sharing(doc: PDFDocument, pictured: PDFPage, changed: Set<PDFDict>): number[] {
  if (changed.size === 0) return [];
  const ctx = doc.context;
  /** Within one object (not following references): whether it holds a changed dictionary, and the references it has. */
  const scan = (o: PDFObject, page: boolean) => {
    const refs: PDFRef[] = [];
    let hit = false;
    const stack: PDFObject[] = [o];
    while (stack.length > 0) {
      const v = stack.pop()!;
      if (v instanceof PDFRef) refs.push(v);
      else if (v instanceof PDFArray) stack.push(...v.asArray());
      else if (v instanceof PDFDict || v instanceof PDFStream) {
        const d = v instanceof PDFStream ? v.dict : v;
        if (changed.has(d)) hit = true;
        for (const [k, x] of d.entries()) {
          // A page's link up the tree leads to every page; inheritance is followed below.
          if (page && v === o && k.decodeText() === 'Parent') continue;
          stack.push(x);
        }
      }
    }
    return { refs, hit };
  };
  // Who links to whom, reversed, then everything that reaches a changed dictionary.
  const into = new Map<string, string[]>();
  const reaches = new Set<string>();
  const queue: string[] = [];
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    const key = String(ref);
    const page = obj instanceof PDFDict && pageNode(obj);
    const { refs, hit } = scan(obj, page);
    if (hit) {
      reaches.add(key);
      queue.push(key);
    }
    for (const r of refs) {
      const target = ctx.lookup(r);
      if (target instanceof PDFDict && pageNode(target)) continue;
      const k = String(r);
      const list = into.get(k);
      if (list) list.push(key);
      else into.set(k, [key]);
    }
  }
  while (queue.length > 0) {
    const k = queue.pop()!;
    const target = ctx.lookup(PDFRef.of(...(k.split(' ').map(Number) as [number, number])));
    // A page reached is marked, but does not pass it on (to the tree, to annotations' /P).
    if (target instanceof PDFDict && pageNode(target)) continue;
    for (const from of into.get(k) ?? []) {
      if (reaches.has(from)) continue;
      reaches.add(from);
      queue.push(from);
    }
  }
  // The form's /DR: a page's widgets draw from it (by their /DA, with /NeedAppearances), listed
  // in /Fields or not, so every page with a widget counts as reaching it (review 3 of #66).
  const form = ctx.lookup(doc.catalog.get(PDFName.of('AcroForm')));
  const dr = form instanceof PDFDict ? form.get(PDFName.of('DR')) : undefined;
  let formHit = false;
  if (dr instanceof PDFRef) formHit = reaches.has(String(dr));
  else if (dr !== undefined) {
    const r = scan(dr, false);
    formHit = r.hit || r.refs.some((x) => reaches.has(String(x)));
  }
  const hasWidget = (page: PDFPage) => {
    const annots = ctx.lookup(page.node.get(PDFName.of('Annots')));
    if (!(annots instanceof PDFArray)) return false;
    return annots.asArray().some((a) => {
      const d = ctx.lookup(a);
      if (!(d instanceof PDFDict)) return false;
      const sub = d.get(PDFName.of('Subtype'));
      return (sub instanceof PDFName && sub.decodeText() === 'Widget') || d.has(PDFName.of('FT'));
    });
  };
  const out: number[] = [];
  for (const [i, other] of doc.getPages().entries()) {
    if (other.node === pictured.node) continue;
    let hit =
      (other.ref !== undefined && reaches.has(String(other.ref))) || (formHit && hasWidget(other));
    if (!hit && !other.node.has(PDFName.of('Resources'))) {
      const raw = inheritedResources(doc, other);
      if (raw instanceof PDFRef) hit = reaches.has(String(raw));
      else if (raw !== undefined) {
        const r = scan(raw, false);
        hit = r.hit || r.refs.some((x) => reaches.has(String(x)));
      }
    }
    if (hit) out.push(i);
  }
  return out;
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
  const pruned = pruneResources(doc, page);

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
  const resources = ctx.obj({ XObject: { Pic: image } });
  // pdf.js merges the /Resources up the page tree into the page's, key by key; an empty entry
  // for each key there leaves it nothing to merge, so the saved page passes the first gate
  // (`inheritedProblem` in versions.ts, review of #68). LibreOffice puts the page's
  // /Resources on the /Pages node too.
  const seen = new Set<string>();
  let up: PDFObject | undefined = page.node.get(PDFName.of('Parent'));
  for (let n = 0; up !== undefined && n < 64; n++) {
    if (up instanceof PDFRef) {
      if (seen.has(String(up))) break;
      seen.add(String(up));
    }
    const node = ctx.lookup(up);
    if (!(node instanceof PDFDict)) break;
    const theirs = ctx.lookup(node.get(PDFName.of('Resources')));
    if (theirs instanceof PDFDict) {
      for (const [key, value] of theirs.entries()) {
        if (resources.has(key)) continue;
        resources.set(key, ctx.lookup(value) instanceof PDFArray ? ctx.obj([]) : ctx.obj({}));
      }
    }
    up = node.get(PDFName.of('Parent'));
  }
  page.node.set(PDFName.of('Resources'), resources);
  page.node.set(PDFName.of('Contents'), contents);
  const existing = new Set<string>();
  for (const [ref] of ctx.enumerateIndirectObjects()) existing.add(String(ref));
  existing.delete(String(contents));
  existing.delete(String(image));
  return {
    removed: [],
    kept: [],
    original: content.content ?? new Uint8Array(0),
    oldParts: content.streams.filter((s) => s.length > 0),
    keptParts: [],
    oldStreams,
    oldRefs,
    oldAnnots,
    contents: String(contents),
    image: String(image),
    existing,
    leftovers: pruned.leftovers,
    oldReach: pruned.old,
    holders: pruned.holders,
    shared: pruned.shared,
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
  // Again, from the saved file rather than the pruning's own reckoning: what the other pages
  // and the rest of the file draw now. Anything the old page's resources reached that is still
  // here and drawn by nothing (the emptied holders excepted) is a leftover.
  const now = new Drawing(out);
  now.rest();
  for (const other of out.getPages()) if (other.node !== page.node) now.page(other);
  now.finish();
  const holders = new Set(r.holders);
  for (const key of r.oldReach) {
    if (holders.has(key) || now.refs.has(key) || now.maybe.has(key)) continue;
    if (ctx.lookup(refOf(key)) !== undefined) {
      fail('something only the old page drew is still in the file');
    }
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
