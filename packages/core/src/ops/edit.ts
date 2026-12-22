// Edit PDF: draw new text, images, shapes, highlights and cover boxes onto existing pages, and
// remove text already on them. Removal is real (content/remove.ts): the text's bytes leave the
// file and the result is read again to check it. Everything else is additive. "Cover" hides page
// content underneath on screen and in print, but does not remove it, and does not hide form
// fields, comments or links (annotations draw above page content). The UI says so, and the op
// reports how many annotations sit under a cover.
import {
  beginText,
  BlendMode,
  concatTransformationMatrix,
  degrees,
  drawObject,
  endText,
  LineCapStyle,
  PDFArray,
  PDFDict,
  PDFName,
  type PDFDocument,
  type PDFFont,
  type PDFImage,
  PDFNumber,
  type PDFPage,
  PDFRef,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  type RGB,
  setCharacterSqueeze,
  setFillingRgbColor,
  setFontAndSize,
  setTextMatrix,
  showText,
  StandardFonts,
} from 'pdf-lib';
import { embedSubset, type EmbeddedFont } from '../content/embed-font.ts';
import { harfbuzz, subsetFont } from '../content/harfbuzz.ts';
import { embedRefusal, faceOffsets, FontTooLarge, readFace } from '../content/sfnt.ts';
import { readPageText, sha256 } from '../content/page.ts';
import {
  type AnnotationKind,
  type AnnotationRemoval,
  annotationsUnder,
  type Blocker,
  type PictureRemoval,
  overlaps as rectsOverlap,
  padRect,
  REDACT_LIMITS,
  REDACT_PAD,
  removeAnnotations,
  replaceWithPicture,
  underBox,
  verifyAnnotationsGone,
  verifyPicture,
} from '../content/redact.ts';
import {
  oldContentKept,
  type Removal,
  type RewriteRequest,
  removeRuns,
  sweepUnreachable,
  verifyRemovals,
} from '../content/remove.ts';
import { checkRefs, type RefReport, refsUnsafe } from '../content/refs.ts';
import { preRemovalFaults } from './check-readers.ts';
import { READ_TWO_WAYS } from '../proof.ts';

import { pictureProblem, readersDisagree, versionsDisagree } from '../content/versions.ts';
import { PdfToolsError } from '../errors.ts';
import { jpegOrientation, sniffImage, validatePng } from '../images.ts';
import { baseName, PDF_MIME } from '../output.ts';
import { forFile, loadPdf, savePdf, stampMetadata } from '../pdf.ts';
import { EDIT_LIMITS, LINE_HEIGHT, MARK_STROKES, shapeStroke, TEXT_ASCENT } from '../limits.ts';
import type { OpContext, OpOutput } from '../protocol.ts';
import { assertEncodable, toUserSpace, visualPage } from '../stamp.ts';
import { listCharacters, unsupportedCharacters } from '../winansi.ts';

/** The message when a page to turn into a picture shares fonts in a way pdf.js may conflate. */
export const PICTURE_FONTS =
  'A page to turn into a picture uses fonts that look like fonts on other pages to PDF readers, so turning it into a picture could change how those pages look. No file was made. Redact with text-only boxes instead, or save the file again in another PDF app first.';

/** A hex colour, `#rrggbb`. */
export type HexColor = string;

export type FontFamily = 'sans' | 'serif' | 'mono';

/**
 * Boxes are fractions (0..1) of the page as displayed (crop box, /Rotate applied), measured from
 * the top-left corner, as in Sign. `page` is 0-based.
 */
interface Box {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export type EditItem =
  | {
      kind: 'text';
      page: number;
      /** Top-left of the first line. */
      x: number;
      y: number;
      /** Lines are separated by `\n`. Latin (WinAnsi) characters only. */
      text: string;
      font: FontFamily;
      bold: boolean;
      italic: boolean;
      /** Points. */
      size: number;
      color: HexColor;
      /**
       * Edit text route 2 (ADR 0010): draw in an installed font, `EditArgs.fonts[font]` (a
       * standalone TrueType font from prepareFont), instead of the standard font `font` names.
       * The text box is still placed by `font`'s ascent. `scale`: horizontal scaling in percent
       * (90 to 100), only when the user chose Squeeze to fit.
       */
      installed?: { font: number; scale?: number };
    }
  | (Box & { kind: 'image'; /** Index into `EditArgs.images`. */ image: number })
  | (Box & {
      kind: 'rectangle' | 'ellipse';
      /** Outline colour, or null for none. */
      stroke: HexColor | null;
      /** Fill colour, or null for none. */
      fill: HexColor | null;
      /** Points. */
      strokeWidth: number;
    })
  | {
      kind: 'line';
      page: number;
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      stroke: HexColor;
      strokeWidth: number;
    }
  | (Box & {
      /** A tick or a cross drawn to fill the box, for filling in forms that have no fields. */
      kind: 'tick' | 'cross';
      color: HexColor;
      /** Points. */
      strokeWidth: number;
    })
  | (Box & { kind: 'highlight'; color: HexColor })
  | (Box & { kind: 'cover'; color: HexColor })
  | (Box & {
      /**
       * Redact an area, text-only way: everything under the box must be text Edit PDF can
       * remove (else the op refuses). Those runs are removed whole and the box is painted black.
       */
      kind: 'redact';
      /** `PageTextInfo.hash` from inspectText. */
      hash: string;
    })
  | {
      /**
       * Redact by turning the page into a picture: `image` (an index into `EditArgs.images`) is a
       * PNG of the page as displayed, black under every box. Core checks those pixels.
       */
      kind: 'redactPage';
      page: number;
      hash: string;
      image: number;
      boxes: { x: number; y: number; width: number; height: number }[];
    }
  | {
      kind: 'removeText';
      page: number;
      /** `PageTextInfo.hash` from inspectText: the page must not have changed since. */
      hash: string;
      /** `TextRun.id`s to remove. */
      runs: number[];
    }
  | {
      /**
       * Edit text in the line's own font (ADR 0010, route 1): the chain's show operators become
       * one string of `text` in the same font, size and place. Refused unless the font in the
       * file can show every character (`TextRun.inPlace`).
       */
      kind: 'rewriteText';
      page: number;
      hash: string;
      /** `TextRun.id` of the line. */
      run: number;
      text: string;
      /** Horizontal scaling in percent (90 to 100), only when the user chose Squeeze to fit. */
      squeeze?: number;
    };

/** `OpOutput.data` of the edit op. */
export interface EditResult {
  /** Annotations (form fields, comments, links) that overlap a cover box and so still show. */
  coveredAnnotations: number;
  /** Text runs removed, per page that had any. */
  removed: { page: number; runs: number }[];
  /** Lines edited in their own font, per page that had any. */
  rewritten: { page: number; runs: number }[];
  /**
   * Annotations taken off with text-only redaction boxes, per page that had any, by kind
   * (pop-ups are counted with the comment they belong to).
   */
  removedAnnotations: { page: number; kinds: Partial<Record<AnnotationKind, number>> }[];
  /** Pages turned into pictures (0-based). */
  pictures: number[];
  /**
   * The removal proof this file needs before anyone may see it (`proofDifference`, proof.ts),
   * or null when nothing was removed and no box was drawn. Core can't run pdf.js, so the caller
   * must do three things:
   * - pass `pages` (pdf.js's count and every page's object), so core can refuse a page list
   *   that differs from its own;
   * - read the original and a proof copy with pdf.js, and compare the page count and each
   *   page's size and turn, then the content of every page (`readPage`,
   *   `proofDifference`), with `removedRuns` as the text that may be gone and `pictures` as
   *   the pages that may have no text, and what every page without removals draws
   *   (`readDrawing`, `drawingDifference`);
   * - search all the saved file's text on every page for the removed words (the editor's
   *   `checkRemoved`).
   * Offering the file without these defeats the 1.6.1 fix.
   */
  proof: { removedRuns: { page: number; ids: number[] }[] } | null;
  /**
   * Other pages (0-based) that share a resources dictionary turning a page into a picture took
   * entries out of. The app compares them, drawn by pdf.js, with the original, and refuses on
   * any difference: what reading their content missed would show there, not leak.
   */
  shared: number[];
}

export interface EditArgs {
  file: { name: string; bytes: ArrayBuffer };
  /** PNG or JPEG images referenced by `image` edits. */
  images: ArrayBuffer[];
  /** Installed fonts referenced by text edits' `installed.font` (ADR 0010, route 2). */
  fonts?: ArrayBuffer[];
  /** Drawn in order, so later items are on top. */
  edits: EditItem[];
  /**
   * For the editor's own check only: text-only redaction boxes are not painted, so a second
   * reader can render the page and see whether anything is left where they would be. Such a
   * file must never be offered to the user.
   */
  unpainted?: boolean;
  /**
   * The pages as the editor's reader (pdf.js) found them: how many, and the object number and
   * generation of every page, each index from 0 to count - 1 once. Required for any removing
   * edit. Readers can walk a damaged page tree differently; then an edit on one page would land
   * on another, or text would stay on a page only one reader shows, so the edit is refused.
   */
  pages?: { count: number; refs: [index: number, num: number, gen: number][] };
}

const HIGHLIGHT_OPACITY = 0.4;

const FONTS: Record<FontFamily, [StandardFonts, StandardFonts, StandardFonts, StandardFonts]> = {
  // regular, bold, italic, bold italic
  sans: [
    StandardFonts.Helvetica,
    StandardFonts.HelveticaBold,
    StandardFonts.HelveticaOblique,
    StandardFonts.HelveticaBoldOblique,
  ],
  serif: [
    StandardFonts.TimesRoman,
    StandardFonts.TimesRomanBold,
    StandardFonts.TimesRomanItalic,
    StandardFonts.TimesRomanBoldItalic,
  ],
  mono: [
    StandardFonts.Courier,
    StandardFonts.CourierBold,
    StandardFonts.CourierOblique,
    StandardFonts.CourierBoldOblique,
  ],
};

const bad = (message: string) => new PdfToolsError('invalid_input', message);
const fraction = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';

function color(v: unknown): RGB {
  if (typeof v !== 'string' || !/^#[0-9a-f]{6}$/i.test(v)) throw bad('A colour is not valid.');
  const n = Number.parseInt(v.slice(1), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

function strokeWidth(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > EDIT_LIMITS.maxStrokeWidth) {
    throw bad('A line width is not valid.');
  }
  return v;
}

function checkBox(e: Box): void {
  if (!fraction(e.x) || !fraction(e.y) || !fraction(e.width) || !fraction(e.height)) {
    throw bad('An item is placed outside the page.');
  }
  if (e.width === 0 || e.height === 0) throw bad('An item has no size.');
}

/** Embedded images, decoded once each and only when used. */
interface Picture {
  image: PDFImage;
  /** EXIF orientation (1-8) of a JPEG, 1 for PNG: how the stored pixels map to the display. */
  orientation: number;
}

/**
 * Where a stored image's normalised point (x, y; origin top-left) shows, per EXIF orientation:
 * 2 mirror, 3 turn 180°, 4 flip, 5 transpose, 6 turn 90° clockwise, 7 transverse, 8 turn 270°.
 */
const ORIENT: Record<number, (x: number, y: number) => [number, number]> = {
  1: (x, y) => [x, y],
  2: (x, y) => [1 - x, y],
  3: (x, y) => [1 - x, 1 - y],
  4: (x, y) => [x, 1 - y],
  5: (x, y) => [y, x],
  6: (x, y) => [1 - y, x],
  7: (x, y) => [1 - y, 1 - x],
  8: (x, y) => [y, 1 - x],
};

function imageStore(doc: PDFDocument, sources: ArrayBuffer[]) {
  const cache = new Map<number, Picture>();
  return async (index: unknown): Promise<Picture> => {
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
      throw bad('An image is missing.');
    }
    const hit = cache.get(index);
    if (hit) return hit;
    const source = sources[index];
    if (!(source instanceof ArrayBuffer)) throw bad('An image is missing.');
    const bytes = new Uint8Array(source);
    const format = sniffImage(bytes);
    if (format !== 'png' && format !== 'jpeg') throw bad('Images must be PNG or JPG.');
    const damaged = () => bad('An image is damaged.');
    if (format === 'png') {
      try {
        validatePng(bytes);
      } catch {
        throw damaged();
      }
    }
    const embedded = await (format === 'png' ? doc.embedPng(bytes) : doc.embedJpg(bytes)).catch(
      () => {
        throw damaged();
      },
    );
    const picture: Picture = {
      image: embedded,
      orientation: format === 'jpeg' ? jpegOrientation(bytes) : 1,
    };
    cache.set(index, picture);
    return picture;
  };
}

function fontStore(doc: PDFDocument) {
  const cache = new Map<StandardFonts, PDFFont>();
  return async (family: unknown, bold: boolean, italic: boolean): Promise<PDFFont> => {
    if (family !== 'sans' && family !== 'serif' && family !== 'mono') throw bad('Unknown font.');
    const name = FONTS[family][(bold ? 1 : 0) + (italic ? 2 : 0)]!;
    let font = cache.get(name);
    if (!font) {
      font = await doc.embedFont(name);
      cache.set(name, font);
    }
    return font;
  };
}

/**
 * Visual bottom-left of a box, mapped to user space with the angle that keeps it upright.
 * `inset` (points) shrinks the box on every side: PDF strokes are centred on the path, while the
 * preview draws its border inside the box.
 */
function boxOrigin(page: PDFPage, e: Box, inset = 0) {
  const { width: W, height: H } = visualPage(page);
  const w = e.width * W - 2 * inset;
  const h = e.height * H - 2 * inset;
  const origin = toUserSpace(page, e.x * W + inset, H - e.y * H - h - inset);
  return { ...origin, w, h, W, H };
}

type Rect = [number, number, number, number];

/** A box's extent in user space, as [x1, y1, x2, y2]. */
function userRect(page: PDFPage, e: Box): Rect {
  const { width: W, height: H } = visualPage(page);
  const a = toUserSpace(page, e.x * W, H - e.y * H);
  const b = toUserSpace(page, (e.x + e.width) * W, H - (e.y + e.height) * H);
  return [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x, b.x), Math.max(a.y, b.y)];
}

/**
 * Rects of the page's visible annotations, in user space. The count they feed is information
 * only, so nothing here may fail the save: an unreadable entry is skipped, and unreadable
 * /Annots counts as none.
 */
function annotationRects(page: PDFPage): Rect[] {
  const ctx = page.doc.context;
  const num = (v: unknown) => (v instanceof PDFNumber ? v.asNumber() : NaN);
  let annots: PDFArray;
  try {
    const value = ctx.lookup(page.node.get(PDFName.of('Annots')));
    if (!(value instanceof PDFArray)) return [];
    annots = value;
  } catch {
    return [];
  }
  const rects: Rect[] = [];
  for (let i = 0; i < annots.size(); i++) {
    try {
      const annot = ctx.lookup(annots.get(i));
      if (!(annot instanceof PDFDict)) continue;
      const rect = ctx.lookup(annot.get(PDFName.of('Rect')));
      if (!(rect instanceof PDFArray) || rect.size() !== 4) continue;
      const flags = num(ctx.lookup(annot.get(PDFName.of('F'))));
      // Hidden or NoView: not shown, as pdf.js skips them.
      if (Number.isFinite(flags) && flags & (2 | 32)) continue;
      if (ctx.lookup(annot.get(PDFName.of('Subtype'))) === PDFName.of('Popup')) continue;
      const n = [0, 1, 2, 3].map((k) => num(ctx.lookup(rect.get(k))));
      if (!n.every(Number.isFinite)) continue;
      const [x1, y1, x2, y2] = n as Rect;
      rects.push([Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)]);
    } catch {
      // An unreadable entry: leave it out of the count.
    }
  }
  return rects;
}

const overlaps = (a: Rect, b: Rect) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

const BLOCKER_TEXT: Record<Blocker, string> = {
  drawing: 'a picture or drawing',
  graphics: 'embedded graphics',
  'locked-text': 'text that can’t be removed',
  annotation:
    'a form field, a pop-up note or reply, or another kind of annotation (such as an attachment)',
  unreadable: 'content that can’t be read',
};

/** Once its text is removed: none of the page's text is left under a text-only redaction box. */
function verifyRedacted(page: PDFPage, rect: Rect): void {
  const text = readPageText(page);
  const fail = (why: string) => {
    throw new PdfToolsError(
      'internal',
      `A redaction could not be verified (${why}), so no file was made.`,
    );
  };
  if (!text.content || text.refuse || text.interpretation.refuse) fail('the page can’t be read');
  const area: Rect = [
    rect[0] - REDACT_PAD,
    rect[1] - REDACT_PAD,
    rect[2] + REDACT_PAD,
    rect[3] + REDACT_PAD,
  ];
  for (const run of text.interpretation.runs) {
    const xs = run.quad.map((q) => q[0]);
    const ys = run.quad.map((q) => q[1]);
    const r: Rect = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    if (rectsOverlap(r, area)) fail('text is still under the box');
  }
}

/** A text item's lines as drawn: CRLF and CR are newlines, tabs are four spaces. */
const textLines = (text: string) => text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');

const SQUEEZE_MIN = 90;

/**
 * The installed fonts the text items use, each checked and embedded once, subset to every
 * character drawn in it. HarfBuzz is loaded only when some item uses one.
 */
async function embedInstalled(
  doc: PDFDocument,
  fonts: unknown,
  edits: EditItem[],
  ctx: OpContext,
): Promise<Map<number, EmbeddedFont>> {
  const used = new Map<number, Set<string>>();
  for (const item of edits) {
    if (typeof item !== 'object' || item === null || item.kind !== 'text') continue;
    if (item.installed === undefined) continue;
    if (typeof item.installed !== 'object' || item.installed === null) {
      throw bad('A change is not valid.');
    }
    const { font, scale } = item.installed as { font: unknown; scale: unknown };
    if (
      typeof font !== 'number' ||
      !Number.isInteger(font) ||
      font < 0 ||
      (scale !== undefined &&
        (typeof scale !== 'number' || !(scale >= SQUEEZE_MIN && scale <= 100)))
    ) {
      throw bad('A change is not valid.');
    }
    if (typeof item.text !== 'string') throw bad('A change is not valid.');
    const chars = used.get(font) ?? new Set<string>();
    for (const line of textLines(item.text)) for (const ch of line) chars.add(ch);
    used.set(font, chars);
  }
  const out = new Map<number, EmbeddedFont>();
  if (used.size === 0) return out;
  if (!Array.isArray(fonts)) throw bad('A font is missing.');
  if (used.size > EDIT_LIMITS.maxFonts) {
    throw bad(`Too many fonts from this computer (the limit is ${EDIT_LIMITS.maxFonts}).`);
  }
  let total = 0;
  for (const index of used.keys()) {
    const source: unknown = fonts[index];
    if (!(source instanceof ArrayBuffer)) throw bad('A font is missing.');
    if (source.byteLength > EDIT_LIMITS.maxFontBytes) throw bad('A font is too large to use.');
    total += source.byteLength;
  }
  if (total > EDIT_LIMITS.maxFontBytesTotal) throw bad('The fonts are too large to use together.');
  const hb = await harfbuzz(ctx.services?.harfbuzz);
  for (const [index, chars] of used) {
    const bytes = new Uint8Array(fonts[index] as ArrayBuffer);
    let refusal: string | null;
    try {
      const offsets = faceOffsets(bytes);
      if (offsets.length !== 1) throw new RangeError('a collection');
      const face = readFace(bytes);
      refusal = embedRefusal(face);
      if (!refusal && face.numGlyphs > EDIT_LIMITS.maxGlyphs) refusal = 'too-large';
      if (!refusal) {
        const missing = [...chars].filter((c) => !face.cmap.has(c.codePointAt(0)!));
        if (missing.length > 0) {
          throw bad(`A font from this computer can’t show ${listCharacters(missing)}.`);
        }
      }
    } catch (e) {
      if (e instanceof PdfToolsError) throw e;
      if (e instanceof FontTooLarge) throw bad('A font from this computer is too large to use.');
      throw bad('A font from this computer could not be read, so it can’t be used.');
    }
    if (refusal === 'restricted') {
      throw bad('A font from this computer doesn’t allow being added to documents.');
    }
    if (refusal === 'not-truetype') throw bad('Only TrueType fonts can be added to a PDF.');
    if (refusal) throw bad('A font from this computer is too large to use.');
    const codePoints = [...chars].map((c) => c.codePointAt(0)!);
    out.set(index, embedSubset(doc, subsetFont(hb, bytes, 0, codePoints), chars));
  }
  return out;
}

/** Where a text item is, for messages: Text “Hello” on page 2. */
function textLabel(text: string, page: number): string {
  const first = text.trim().split('\n')[0]!.trim();
  return `Text “${first.length > 20 ? `${first.slice(0, 20)}…` : first}” on page ${page + 1}`;
}

/**
 * Refuses unless the editor's page list (pdf.js's) is core's: the same count, every page from
 * 0 to count - 1 named exactly once, and each the same object. A page only one reader sees, or
 * pages in another order, refuse.
 */
export function checkPages(doc: PDFDocument, seen: NonNullable<EditArgs['pages']>): void {
  const all = doc.getPages();
  const named = new Set<number>();
  const same =
    seen !== null &&
    typeof seen === 'object' &&
    Array.isArray(seen.refs) &&
    seen.count === all.length &&
    seen.refs.length === seen.count &&
    seen.refs.every((entry) => {
      if (!Array.isArray(entry) || entry.length !== 3) return false;
      const [index, num, gen] = entry;
      if (!Number.isInteger(index) || named.has(index)) return false;
      named.add(index);
      return all[index]?.ref.objectNumber === num && all[index]?.ref.generationNumber === gen;
    });
  if (!same) {
    throw bad('This file’s pages can be read in more than one way, so it can’t be edited safely.');
  }
}

/**
 * Give a page that inherits its /Resources a copy of its own (the same entries) before anything
 * is drawn on it. Drawing makes pdf-lib normalise the page, which adds empty /Font, /XObject and
 * /ExtGState to the /Resources it finds; on an inherited dictionary that changes every page
 * sharing it, and a page with resources of its own then takes the new keys from its page tree,
 * which the saved file's first gate refuses (review of #68, nit B). The page reads the same:
 * the first gate already refuses a page tree whose /Resources pdf.js would merge.
 */
function ownResources(page: PDFPage): void {
  if (page.node.get(PDFName.of('Resources')) !== undefined) return;
  const inherited = page.node.Resources();
  if (inherited instanceof PDFDict) {
    page.node.set(PDFName.of('Resources'), inherited.clone(page.doc.context));
  }
}

/**
 * The edit op. When it removes anything (`redact`, `redactPage`, `removeText`, `rewriteText`),
 * its result is not proven until the caller has compared pdf.js's reading of the original with
 * its reading of the result (`EditResult.proof`): core reads what pdf-lib reads, and a damaged
 * file can be another page to pdf.js. The editor always does so before offering a download.
 */
export async function edit(args: EditArgs, ctx: OpContext): Promise<OpOutput> {
  const unpainted = args.unpainted === true;
  const edits: unknown = args.edits;
  if (!Array.isArray(edits) || edits.length === 0) throw bad('Make at least one change first.');
  if (edits.length > EDIT_LIMITS.edits) {
    throw bad(`Too many changes at once (the limit is ${EDIT_LIMITS.edits}).`);
  }
  const images: unknown = args.images ?? [];
  if (!Array.isArray(images) || images.length > EDIT_LIMITS.images) {
    throw bad(`Too many images (the limit is ${EDIT_LIMITS.images}).`);
  }

  return forFile(args.file.name, async () => {
    // pdf-lib's objects are compared with the cross-reference table pdf.js follows, and every
    // reference must name an object exactly (content/versions.ts, content/refs.ts): otherwise a
    // page, an annotation or a part of a page that the viewer shows could be another object, or
    // nothing, to this op. Removal is refused when they could differ.
    let refs: RefReport = { wrongGeneration: 0, missing: 0, tooLarge: false };
    let readers: string | null = null;
    const doc = await loadPdf(args.file.bytes, {
      onReaders: (why) => (readers = why),
      onRefs: (r) => (refs = r),
    });
    const removing = (edits as unknown[]).some((e) => {
      const kind = (e as { kind?: unknown } | null)?.kind;
      return (
        kind === 'redact' ||
        kind === 'redactPage' ||
        kind === 'removeText' ||
        kind === 'rewriteText'
      );
    });
    // The same verdict checkReaders gives (ops/check-readers.ts).
    if (removing && preRemovalFaults(refs, readers).length > 0) {
      throw bad(READ_TWO_WAYS);
    }
    // A removal needs the viewer's page list: without it, text could stay on a page only one
    // reader shows (review 3).
    if (removing && args.pages === undefined) {
      throw bad('A removal needs the list of pages the viewer shows.');
    }
    if (args.pages !== undefined) checkPages(doc, args.pages);
    const pages = doc.getPages();
    const image = imageStore(doc, images as ArrayBuffer[]);
    const font = fontStore(doc);
    const installed = await embedInstalled(doc, args.fonts, edits as EditItem[], ctx);
    const covers = new Map<number, Rect[]>();

    // Redactions: pictures are made per page; text-only boxes become removals plus a black box.
    const pictures = new Map<number, Extract<EditItem, { kind: 'redactPage' }>>();
    const redacts: { page: number; rect: Rect }[] = [];
    const validHash = (h: unknown) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h);
    for (const item of edits as EditItem[]) {
      if (typeof item !== 'object' || item === null || item.kind !== 'redactPage') continue;
      const { page, hash, image: img, boxes } = item as Record<string, unknown>;
      if (typeof page !== 'number' || !Number.isInteger(page) || !pages[page]) {
        throw bad('A change is on a page that does not exist.');
      }
      if (
        !validHash(hash) ||
        typeof img !== 'number' ||
        !Number.isInteger(img) ||
        !((images as unknown[])[img] instanceof ArrayBuffer) ||
        !Array.isArray(boxes) ||
        boxes.length === 0 ||
        boxes.length > EDIT_LIMITS.edits
      ) {
        throw bad('A change is not valid.');
      }
      for (const b of boxes as Box[]) {
        if (typeof b !== 'object' || b === null) throw bad('A change is not valid.');
        checkBox({ ...b, page });
      }
      if (pictures.has(page)) throw bad('A change is not valid.');
      pictures.set(page, item as Extract<EditItem, { kind: 'redactPage' }>);
    }
    if (pictures.size > REDACT_LIMITS.pictures) {
      throw bad(`Too many pages turned into pictures (the limit is ${REDACT_LIMITS.pictures}).`);
    }
    if (pictures.size > 0) {
      // pdf.js shares fonts between pages in caches for the whole document; strict rules keep
      // a pictured page's fonts apart from every other page's (pictureProblem, review 12).
      const root = doc.context.trailerInfo.Root;
      let why: string | null;
      try {
        why =
          root instanceof PDFRef
            ? pictureProblem(
                doc.context,
                root,
                [...pictures.keys()].map((n) => pages[n]!.node),
              )
            : 'the document has no /Root reference';
      } catch {
        why = 'the file could not be checked';
      }
      if (why !== null) throw bad(PICTURE_FONTS);
    }

    // Removals first: drawing adds content to the page, which would change its hash.
    const wanted = new Map<
      number,
      { hash: string; runs: number[]; rewrite: Map<number, RewriteRequest> }
    >();
    const want = (
      page: number,
      hash: string,
      runs: number[],
      rewrite?: [number, RewriteRequest],
    ) => {
      const prior = wanted.get(page);
      if (prior && prior.hash !== hash) throw bad('A change is not valid.');
      const all = [...(prior?.runs ?? []), ...runs];
      const edits = new Map(prior?.rewrite ?? []);
      if (rewrite) {
        if (edits.has(rewrite[0])) throw bad('A change is not valid.');
        edits.set(...rewrite);
      }
      if (all.length + edits.size > EDIT_LIMITS.removeRuns) {
        throw bad('Too much text removed at once.');
      }
      wanted.set(page, { hash, runs: all, rewrite: edits });
    };
    for (const item of edits as EditItem[]) {
      if (typeof item !== 'object' || item === null || item.kind !== 'redact') continue;
      const page = pages[item.page];
      if (typeof item.page !== 'number' || !Number.isInteger(item.page) || !page) {
        throw bad('A change is on a page that does not exist.');
      }
      checkBox(item);
      if (!validHash(item.hash)) throw bad('A change is not valid.');
      if (pictures.has(item.page)) throw bad('A change is not valid.');
      const text = readPageText(page);
      if ((await sha256(text.content ?? new Uint8Array(0))) !== item.hash) {
        throw bad('The page changed since its text was read. Open the file again.');
      }
      const rect = userRect(page, item);
      const { runs, blockers } = underBox(page, text, rect);
      if (blockers.length > 0) {
        throw bad(
          `Something under a redaction box on page ${item.page + 1} can’t be removed (${blockers.map((b) => BLOCKER_TEXT[b]).join(', ')}). Turn the page into a picture to redact it.`,
        );
      }
      if (runs.length > 0)
        want(
          item.page,
          item.hash,
          runs.map((r) => r.id),
        );
      redacts.push({ page: item.page, rect });
    }
    for (const item of edits as EditItem[]) {
      if (typeof item !== 'object' || item === null || item.kind !== 'removeText') continue;
      const { page, hash, runs } = item as { page: unknown; hash: unknown; runs: unknown };
      if (typeof page !== 'number' || !Number.isInteger(page) || !pages[page]) {
        throw bad('A change is on a page that does not exist.');
      }
      if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash))
        throw bad('A change is not valid.');
      if (
        !Array.isArray(runs) ||
        runs.length === 0 ||
        runs.length > EDIT_LIMITS.removeRuns ||
        !runs.every((r) => typeof r === 'number' && Number.isInteger(r) && r >= 0)
      ) {
        throw bad('A change is not valid.');
      }
      if (pictures.has(page)) throw bad('A change is not valid.');
      want(page, hash, runs as number[]);
    }
    for (const item of edits as EditItem[]) {
      if (typeof item !== 'object' || item === null || item.kind !== 'rewriteText') continue;
      const { page, hash, run, text, squeeze } = item as Record<string, unknown>;
      if (typeof page !== 'number' || !Number.isInteger(page) || !pages[page]) {
        throw bad('A change is on a page that does not exist.');
      }
      if (
        !validHash(hash) ||
        typeof run !== 'number' ||
        !Number.isInteger(run) ||
        run < 0 ||
        typeof text !== 'string' ||
        (squeeze !== undefined && typeof squeeze !== 'number')
      ) {
        throw bad('A change is not valid.');
      }
      if (pictures.has(page)) throw bad('A change is not valid.');
      want(
        page,
        hash as string,
        [],
        [run, { text, ...(squeeze !== undefined ? { squeeze: squeeze as number } : {}) }],
      );
    }
    if (
      (wanted.size > 0 || redacts.length > 0) &&
      versionsDisagree(new Uint8Array(args.file.bytes))
    ) {
      throw bad(
        'This file has two versions of some of its parts, and PDF readers may not agree on which one is shown, so its text can’t be removed.',
      );
    }
    const removals = new Map<number, Removal>();
    for (const [pageIndex, w] of wanted) {
      removals.set(pageIndex, await removeRuns(doc, pages[pageIndex]!, w.hash, w.runs, w.rewrite));
    }
    const pictured = new Map<number, PictureRemoval>();
    for (const [pageIndex, p] of pictures) {
      const png = new Uint8Array((images as ArrayBuffer[])[p.image]!);
      pictured.set(
        pageIndex,
        await replaceWithPicture(doc, pages[pageIndex]!, p.hash, png, p.boxes),
      );
    }
    // Before anything is drawn (text placed on top of a redaction is the user's own): no text of
    // the page is left under a box. verifyRemovals then proves, from the saved file, that the
    // page's original text is exactly what was kept here.
    for (const r of redacts) verifyRedacted(pages[r.page]!, r.rect);
    // Annotations under text-only boxes go, with their threads and form fields (amendment 1).
    const annotRemovals: AnnotationRemoval[] = [];
    const removedAnnotations: EditResult['removedAnnotations'] = [];
    for (const pageIndex of new Set(redacts.map((r) => r.page))) {
      const page = pages[pageIndex]!;
      const areas = redacts
        .filter((r) => r.page === pageIndex)
        .map((r) => padRect(r.rect, REDACT_PAD));
      const plan = annotationsUnder(doc, page, areas);
      if (plan.locked) {
        throw bad(
          `Something under a redaction box on page ${pageIndex + 1} can’t be removed (${BLOCKER_TEXT.annotation}). Turn the page into a picture to redact it.`,
        );
      }
      if (plan.annots.length === 0) continue;
      annotRemovals.push(removeAnnotations(doc, page, pageIndex, plan, areas));
      const kinds: Partial<Record<AnnotationKind, number>> = {};
      for (const a of plan.annots) {
        if (a.subtype !== 'Popup') kinds[a.kind] = (kinds[a.kind] ?? 0) + 1;
      }
      removedAnnotations.push({ page: pageIndex, kinds });
    }

    for (const [i, item] of (edits as EditItem[]).entries()) {
      if (typeof item !== 'object' || item === null) throw bad('A change is not valid.');
      const pageIndex: unknown = item.page;
      if (typeof pageIndex !== 'number' || !Number.isInteger(pageIndex)) {
        throw bad('A change is on a page that does not exist.');
      }
      const page = pages[pageIndex];
      if (!page) throw bad('A change is on a page that does not exist.');
      ownResources(page);

      switch (item.kind) {
        case 'removeText':
        case 'rewriteText':
        case 'redactPage':
          break;
        case 'redact': {
          if (unpainted) {
            // Everything drawing the box does to the page but the box: pdf-lib normalises the
            // page (a /Contents array, /Font, /XObject and /ExtGState added to its own
            // /Resources, an /Annots array) and adds a content stream. The proof copy must
            // differ from the download by the box alone (review of #68, B1).
            page.pushOperators();
            break;
          }
          const o = boxOrigin(page, item);
          page.drawRectangle({
            x: o.x,
            y: o.y,
            width: o.w,
            height: o.h,
            rotate: degrees(o.angle),
            color: rgb(0, 0, 0),
          });
          break;
        }
        case 'text': {
          if (!fraction(item.x) || !fraction(item.y)) throw bad('Text is placed outside the page.');
          if (typeof item.text !== 'string' || item.text.trim() === '') {
            throw bad('A text box is empty.');
          }
          if (item.text.length > EDIT_LIMITS.textLength) throw bad('A text box is too long.');
          const size = item.size;
          if (
            typeof size !== 'number' ||
            !Number.isFinite(size) ||
            size < EDIT_LIMITS.minFontSize ||
            size > EDIT_LIMITS.maxFontSize
          ) {
            throw bad(
              `Text size must be between ${EDIT_LIMITS.minFontSize} and ${EDIT_LIMITS.maxFontSize}.`,
            );
          }
          if (!isBool(item.bold) || !isBool(item.italic)) throw bad('A text style is not valid.');
          if (item.font !== 'sans' && item.font !== 'serif' && item.font !== 'mono') {
            throw bad('Unknown font.');
          }
          const fill = color(item.color);
          const { width: W, height: H } = visualPage(page);
          const ascent = TEXT_ASCENT[item.font] * size;
          // Tabs are not printable in WinAnsi, and pasted text often has them.
          const lines = textLines(item.text);
          const local = item.installed ? installed.get(item.installed.font) : undefined;
          if (local) {
            // Route 2: a subset of an installed font, drawn with the same placement.
            const name = page.node.newFontDictionary('Local', local.ref);
            const [r, g, b] = [fill.red, fill.green, fill.blue];
            lines.forEach((line, n) => {
              if (line === '') return;
              const p = toUserSpace(
                page,
                item.x * W,
                H - item.y * H - ascent - n * size * LINE_HEIGHT,
              );
              const a = (p.angle * Math.PI) / 180;
              page.pushOperators(
                pushGraphicsState(),
                beginText(),
                setFillingRgbColor(r, g, b),
                setFontAndSize(name, size),
                ...(item.installed?.scale ? [setCharacterSqueeze(item.installed.scale)] : []),
                setTextMatrix(Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), p.x, p.y),
                showText(local.encode(line)),
                endText(),
                popGraphicsState(),
              );
            });
            break;
          }
          const f = await font(item.font, item.bold, item.italic);
          const unsupported = unsupportedCharacters(item.text);
          if (unsupported.length > 0) {
            throw bad(
              `${textLabel(item.text, pageIndex)} uses characters the standard PDF fonts cannot show: ${listCharacters(unsupported)}. Use Latin letters, digits and common punctuation.`,
            );
          }
          for (const line of lines) assertEncodable(f, line, textLabel(item.text, pageIndex));
          lines.forEach((line, n) => {
            if (line === '') return;
            const p = toUserSpace(
              page,
              item.x * W,
              H - item.y * H - ascent - n * size * LINE_HEIGHT,
            );
            page.drawText(line, {
              x: p.x,
              y: p.y,
              size,
              font: f,
              color: fill,
              rotate: degrees(p.angle),
            });
          });
          break;
        }
        case 'image': {
          checkBox(item);
          const { image: img, orientation } = await image(item.image);
          // The box is the image as displayed. Map the image's unit square (u, v; origin
          // bottom-left) through its EXIF orientation into the box, then to user space. Three
          // points fix the affine matrix, turns and mirrors alike.
          const { width: W, height: H } = visualPage(page);
          const orient = ORIENT[orientation] ?? ORIENT[1]!;
          const at = (u: number, v: number) => {
            const [sx, sy] = orient(u, 1 - v); // display point, origin top-left
            return toUserSpace(
              page,
              (item.x + sx * item.width) * W,
              H - (item.y + sy * item.height) * H,
            );
          };
          const p0 = at(0, 0);
          const pu = at(1, 0);
          const pv = at(0, 1);
          const name = page.node.newXObject('Image', img.ref);
          page.pushOperators(
            pushGraphicsState(),
            concatTransformationMatrix(
              pu.x - p0.x,
              pu.y - p0.y,
              pv.x - p0.x,
              pv.y - p0.y,
              p0.x,
              p0.y,
            ),
            drawObject(name),
            popGraphicsState(),
          );
          break;
        }
        case 'rectangle':
        case 'ellipse': {
          checkBox(item);
          const stroke = item.stroke === null ? undefined : color(item.stroke);
          const fill = item.fill === null ? undefined : color(item.fill);
          if (!stroke && !fill) throw bad('A shape needs an outline or a fill.');
          const { width: W, height: H } = visualPage(page);
          const borderWidth = stroke
            ? shapeStroke(strokeWidth(item.strokeWidth), item.width * W, item.height * H)
            : 0;
          const o = boxOrigin(page, item, borderWidth / 2);
          if (item.kind === 'rectangle') {
            page.drawRectangle({
              x: o.x,
              y: o.y,
              width: o.w,
              height: o.h,
              rotate: degrees(o.angle),
              ...(fill ? { color: fill } : {}),
              ...(stroke ? { borderColor: stroke, borderWidth } : {}),
            });
          } else {
            const centre = toUserSpace(
              page,
              (item.x + item.width / 2) * o.W,
              o.H - (item.y + item.height / 2) * o.H,
            );
            page.drawEllipse({
              x: centre.x,
              y: centre.y,
              xScale: o.w / 2,
              yScale: o.h / 2,
              rotate: degrees(centre.angle),
              ...(fill ? { color: fill } : {}),
              ...(stroke ? { borderColor: stroke, borderWidth } : {}),
            });
          }
          break;
        }
        case 'line': {
          if (![item.x1, item.y1, item.x2, item.y2].every(fraction)) {
            throw bad('A line is placed outside the page.');
          }
          const { width: W, height: H } = visualPage(page);
          const start = toUserSpace(page, item.x1 * W, H - item.y1 * H);
          const end = toUserSpace(page, item.x2 * W, H - item.y2 * H);
          page.drawLine({
            start,
            end,
            thickness: strokeWidth(item.strokeWidth),
            color: color(item.stroke),
          });
          break;
        }
        case 'tick':
        case 'cross': {
          checkBox(item);
          const thickness = strokeWidth(item.strokeWidth);
          const ink = color(item.color);
          const { width: W, height: H } = visualPage(page);
          const at = (fx: number, fy: number) =>
            toUserSpace(page, (item.x + fx * item.width) * W, H - (item.y + fy * item.height) * H);
          for (const [x1, y1, x2, y2] of MARK_STROKES[item.kind]) {
            page.drawLine({
              start: at(x1, y1),
              end: at(x2, y2),
              thickness,
              color: ink,
              lineCap: LineCapStyle.Round,
            });
          }
          break;
        }
        case 'highlight':
        case 'cover': {
          checkBox(item);
          if (item.kind === 'cover') {
            const list = covers.get(pageIndex) ?? [];
            list.push(userRect(page, item));
            covers.set(pageIndex, list);
          }
          const o = boxOrigin(page, item);
          page.drawRectangle({
            x: o.x,
            y: o.y,
            width: o.w,
            height: o.h,
            rotate: degrees(o.angle),
            color: color(item.color),
            ...(item.kind === 'highlight'
              ? { opacity: HIGHLIGHT_OPACITY, blendMode: BlendMode.Multiply }
              : {}),
          });
          break;
        }
        default:
          throw bad('A change is not valid.');
      }
      ctx.progress((0.7 * (i + 1)) / edits.length);
    }

    let coveredAnnotations = 0;
    for (const [pageIndex, rects] of covers) {
      for (const a of annotationRects(pages[pageIndex]!)) {
        if (rects.some((r) => overlaps(a, r))) coveredAnnotations++;
      }
    }

    let bytes: Uint8Array;
    if (removals.size > 0 || pictured.size > 0 || redacts.length > 0) {
      // Nothing may keep a copy of removed text: drop every object left unreachable, then
      // read the result again and check it before handing it over.
      stampMetadata(doc);
      await doc.flush();
      sweepUnreachable(doc.context);
      const checked = new Map<number, Removal>([...removals, ...pictured]);
      // Something other than a page's /Contents still uses an edited page's old content (a
      // comment's appearance, a font entry...): saving would keep a copy of the removed text.
      const kept = oldContentKept(doc, checked);
      if (kept.length > 0) {
        const list = kept.map((i) => i + 1).join(', ');
        const which =
          kept.length === 1 ? `Page ${list}’s content is` : `The content of pages ${list} is`;
        throw new PdfToolsError(
          'unsupported',
          `${which} also used by another part of the file, such as a comment, so it can’t be changed without leaving a copy of what was removed. No file was made.`,
        );
      }
      bytes = await savePdf(doc);
      ctx.progress(0.85);
      const out = await loadPdf(bytes);
      if (refsUnsafe(checkRefs(out.context)) || readersDisagree(bytes, out.context) !== null) {
        throw new PdfToolsError(
          'internal',
          'The saved file names some of its parts in a way PDF readers can read differently. No file was made.',
        );
      }
      await verifyRemovals(out, checked);
      const outPages = out.getPages();
      for (const [i, r] of pictured) verifyPicture(out, outPages[i]!, r);
      for (const r of annotRemovals) verifyAnnotationsGone(out, r);
    } else {
      bytes = await savePdf(doc);
    }
    ctx.progress(1);
    const removed = [...removals]
      .map(([page, r]) => ({ page, runs: r.removed.length - (r.rewrites?.length ?? 0) }))
      .filter((r) => r.runs > 0);
    const rewritten = [...removals]
      .map(([page, r]) => ({ page, runs: r.rewrites?.length ?? 0 }))
      .filter((r) => r.runs > 0);
    const data: EditResult = {
      coveredAnnotations,
      removed,
      rewritten,
      removedAnnotations,
      pictures: [...pictured.keys()],
      proof:
        removals.size > 0 || pictured.size > 0 || redacts.length > 0
          ? {
              removedRuns: [...removals].map(([page, r]) => ({
                page,
                ids: r.removed.map((run) => run.id),
              })),
            }
          : null,
      shared: [...new Set([...pictured.values()].flatMap((r) => r.shared))]
        .filter((p) => !pictured.has(p))
        .sort((a, b) => a - b),
    };
    return {
      files: [{ name: `${baseName(args.file.name)}-edited.pdf`, mime: PDF_MIME, bytes }],
      data,
    };
  });
}
