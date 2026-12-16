// The removal proof (ADR 0009, 1.6.1): what pdf.js shows of the original and what it shows of
// the saved file must be the same, apart from the text core says it removed.
//
// Core edits what pdf-lib reads; the editor shows what pdf.js reads. In a damaged or doctored
// file the two can be different pages, and then a box removes text the user never saw while the
// text they did see stays somewhere. Core refuses the files it knows to be ambiguous
// (`readersDisagree`, `checkRefs`), but it can't know how pdf.js reads every damaged file. So
// the caller reads both files with pdf.js and compares them here; the saved file is pdf-lib's
// full rewrite of what it read, so any page pdf-lib read differently shows up as a difference.
//
// This module is pure: the caller gathers each page with `readPage` (pdf.js, in the browser or
// in tests) and renders pages for `pixelDifference`. No file with a removal may be offered to
// the user until `proofDifference` returned null for every page, and `drawingDifference` for
// every page without removals (see `EditResult.proof`). The proof checks that nothing else changed;
// that the removed text is gone is a separate check (the editor's `checkRemoved`).

import type { FractionBox } from './ops/inspect-text.ts';

/** Tolerances, stated so a review can check they can't hide a word. */
export const PROOF = {
  /** Points: how far a kept text item's origin or height may move. */
  pointSlack: 0.1,
  /** Points added around each removed run's box when deciding what it took with it. */
  maskPadPt: 1.5,
  /** A pixel differs when a colour channel differs by more than this (0-255). */
  channel: 48,
  /** More differing pixels than this, outside the removed runs, refuses. */
  pixels: 4,
  /**
   * Points added around a redaction box when deciding which annotations it may take: core's
   * `REDACT_PAD` (content/redact.ts; a test keeps the two equal).
   */
  annotationPadPt: 1,
} as const;

/** One pdf.js text item. Positions in points (user space) and in visual page fractions. */
export interface SeenItem {
  str: string;
  /** pdf.js's transform; a non-finite value is kept as null. */
  transform: (number | null)[];
  height: number | null;
  /** The item's box, visual fractions, top-down; the whole page when pdf.js can't place it. */
  box: FractionBox;
  /** A point a third of the way up the text at its start and at its end, visual fractions. */
  from: [number, number];
  to: [number, number];
}

/** One pdf.js annotation, as the fields a reader shows or follows. */
export type SeenAnnotation = Record<string, unknown>;

export interface PageReading {
  /** The page as shown, in points. */
  width: number;
  height: number;
  rotate: number;
  items: SeenItem[];
  annotations: SeenAnnotation[];
}

/** The parts of a pdf.js page proxy `readPage` uses. */
export interface PdfjsPage {
  rotate: number;
  getViewport(o: { scale: number }): {
    width: number;
    height: number;
    convertToViewportPoint(x: number, y: number): number[];
  };
  getTextContent(): Promise<{ items: unknown[] }>;
  getAnnotations(): Promise<unknown[]>;
}

const ANNOTATION_FIELDS = [
  'annotationType',
  'subtype',
  'rect',
  'url',
  'unsafeUrl',
  'dest',
  'action',
  'actions',
  'newWindow',
  'attachment',
  'contentsObj',
  'richText',
  'titleObj',
  'fieldName',
  'fieldValue',
  'fieldType',
  'buttonValue',
  'options',
  'hidden',
  'noView',
  'parentType',
  'parentRect',
  // Whether the annotation has an appearance stream (not one pdf.js generates): `renderChecks`.
  'hasAppearance',
] as const;

/**
 * Annotations pdf.js doesn't draw on the canvas without an appearance stream (a link, a pop-up,
 * a note's icon is HTML only). Every other kind it draws, from /AP or from its own drawing.
 */
const UNDRAWN_WITHOUT_AP = new Set(['Link', 'Popup', 'Text']);

const round = (v: number) => Math.round(v * 100) / 100;

function plain(v: unknown, depth = 0): unknown {
  if (depth > 6) return '…';
  if (typeof v === 'number') return Number.isFinite(v) ? round(v) : null;
  if (v === null || typeof v !== 'object') return v;
  if (ArrayBuffer.isView(v)) return Array.from(v as unknown as ArrayLike<number>).slice(0, 64);
  if (Array.isArray(v)) return v.map((x) => plain(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v).sort()) {
    const x = (v as Record<string, unknown>)[k];
    if (typeof x !== 'function') out[k] = plain(x, depth + 1);
  }
  return out;
}

/** Read one page with pdf.js: its size, its text items and its annotations. */
export async function readPage(page: PdfjsPage): Promise<PageReading> {
  const viewport = page.getViewport({ scale: 1 });
  const at = (x: number, y: number): [number, number] => {
    const [vx, vy] = viewport.convertToViewportPoint(x, y) as [number, number];
    return [vx / viewport.width, vy / viewport.height];
  };
  const items: SeenItem[] = [];
  for (const raw of (await page.getTextContent()).items) {
    const it = raw as { str?: unknown; transform?: number[]; width?: number; height?: number };
    if (typeof it.str !== 'string' || it.str.trim() === '') continue;
    const t = it.transform ?? [];
    const [a, b, , , e, f] = t;
    const w = it.width;
    const finite = [a, b, e, f, w, it.height].every(
      (v) => typeof v === 'number' && Number.isFinite(v),
    );
    const transform = t.map((v) => (Number.isFinite(v) ? v : null));
    if (!finite) {
      items.push({
        str: it.str,
        transform,
        height: null,
        box: { x: 0, y: 0, width: 1, height: 1 },
        from: [0, 0],
        to: [1, 1],
      });
      continue;
    }
    const len = Math.hypot(a!, b!) || 1;
    const [dx, dy] = [a! / len, b! / len];
    const h = it.height || len;
    const point = (along: number, up: number) =>
      at(e! + dx * along - dy * up, f! + dy * along + dx * up);
    const corners = [point(0, -0.25 * h), point(w!, -0.25 * h), point(w!, h), point(0, h)];
    const xs = corners.map((c) => c[0]);
    const ys = corners.map((c) => c[1]);
    const x1 = Math.min(...xs);
    const y1 = Math.min(...ys);
    items.push({
      str: it.str,
      transform,
      height: it.height ?? null,
      box: { x: x1, y: y1, width: Math.max(...xs) - x1, height: Math.max(...ys) - y1 },
      from: point(0, h * 0.3),
      to: point(w!, h * 0.3),
    });
  }
  /** A rect [x1, y1, x2, y2] in points as a visual box, or none. */
  const boxOf = (rect: unknown): FractionBox | null => {
    if (!Array.isArray(rect) || rect.length !== 4) return null;
    const [x1, y1, x2, y2] = rect as number[];
    if (![x1, y1, x2, y2].every((v) => Number.isFinite(v))) return null;
    const c = [at(x1!, y1!), at(x2!, y2!)];
    const x = Math.min(c[0]![0], c[1]![0]);
    const y = Math.min(c[0]![1], c[1]![1]);
    return {
      x,
      y,
      width: Math.max(c[0]![0], c[1]![0]) - x,
      height: Math.max(c[0]![1], c[1]![1]) - y,
    };
  };
  const annotations = (await page.getAnnotations()).map((raw) => {
    const a = raw as Record<string, unknown>;
    const out: SeenAnnotation = {};
    for (const k of ANNOTATION_FIELDS) if (a[k] !== undefined) out[k] = plain(a[k]);
    // Where it is (and, for a pop-up, its parent), for redaction boxes that remove it.
    out.box = boxOf(a.rect);
    out.parentBox = boxOf(a.parentRect);
    return out;
  });
  return {
    width: round(viewport.width),
    height: round(viewport.height),
    rotate: page.rotate,
    items,
    annotations,
  };
}

const inside = (b: FractionBox, x: number, y: number) =>
  x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height;
const within = (a: FractionBox, b: FractionBox) =>
  a.x >= b.x && a.y >= b.y && a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height;
const meets = (a: FractionBox, b: FractionBox) =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
const pad = (b: FractionBox, px: number, py: number): FractionBox => ({
  x: b.x - px,
  y: b.y - py,
  width: b.width + 2 * px,
  height: b.height + 2 * py,
});
const quote = (s: string) => JSON.stringify(s.length > 40 ? `${s.slice(0, 40)}…` : s);
const bare = (s: string) => s.replace(/\s+/g, '');

/** Whether `small` can be made from `big` by deleting characters; the deleted indexes. */
function deletions(big: string, small: string): number[] | null {
  const gone: number[] = [];
  let j = 0;
  for (let i = 0; i < big.length; i++) {
    if (j < small.length && big[i] === small[j]) j++;
    else gone.push(i);
  }
  return j === small.length ? gone : null;
}

/**
 * Why pdf.js's reading of a page of the saved file (`after`) differs from its reading of the
 * same page of the original (`before`), or null. `removed` are the boxes (visual fractions) of
 * the runs core reports it removed from this page, from inspectText; `picture` is a page saved
 * as a picture (it must have no text and no annotations left).
 *
 * Strict: every text item of the original must be in the saved page with the same text, origin
 * and height (within `PROOF.pointSlack`), unless it lies inside a removed run. An item that
 * straddles a removed run's edge may lose only characters that lie inside it (by position along
 * the item), and gain none. Any text in the saved page not accounted for this way differs,
 * whatever it says and however small or hidden. Annotations must be equal, except that one
 * under a redaction box (`covers`), or a pop-up whose parent is, may be gone.
 */
export function proofDifference(
  before: PageReading,
  after: PageReading,
  removed: FractionBox[],
  picture = false,
  covers: FractionBox[] = [],
): string | null {
  if (before.width !== after.width || before.height !== after.height) {
    return 'the page has another size';
  }
  if (before.rotate !== after.rotate) return 'the page is turned differently';
  if (picture) {
    if (after.items.length > 0) return `text ${quote(after.items[0]!.str)} is on a pictured page`;
    if (after.annotations.length > 0) return 'a pictured page still has annotations';
    return null;
  }
  const left = before.annotations.map((x) => JSON.stringify(x));
  for (const n of after.annotations) {
    const k = left.indexOf(JSON.stringify(n));
    if (k < 0) return 'the annotations differ';
    left.splice(k, 1);
  }
  const removable = new Set(coveredAnnotations(before, covers).map((x) => JSON.stringify(x)));
  if (left.some((x) => !removable.has(x))) return 'the annotations differ';

  const px = PROOF.maskPadPt / before.width;
  const py = PROOF.maskPadPt / before.height;
  const masks = removed.map((r) => pad(r, px, py));
  const used = new Set<number>();
  const slack = PROOF.pointSlack;
  const close = (x: number | null | undefined, y: number | null | undefined, eps: number) =>
    x === y || (typeof x === 'number' && typeof y === 'number' && Math.abs(x - y) <= eps);
  const sameItem = (o: SeenItem, n: SeenItem) =>
    o.str.trim() === n.str.trim() &&
    o.transform.length === n.transform.length &&
    o.transform.every((v, i) => close(v, n.transform[i], i < 4 ? 0.01 : slack)) &&
    close(o.height, n.height, slack);

  const split: SeenItem[] = [];
  for (const o of before.items) {
    if (masks.some((m) => within(o.box, m))) continue; // removed with its run
    if (removed.some((r) => meets(o.box, r))) {
      split.push(o);
      continue;
    }
    const k = after.items.findIndex((n, i) => !used.has(i) && sameItem(o, n));
    if (k < 0) return `text ${quote(o.str)} is missing or moved`;
    used.add(k);
  }
  for (const o of split) {
    // What is left of it: unmatched items whose middle is inside its box, along its direction.
    const area = pad(o.box, px, py);
    const [dx, dy] = [o.to[0] - o.from[0], o.to[1] - o.from[1]];
    // A piece of the item keeps its matrix (direction and size) and its baseline: another
    // item crossing the box (a diagonal watermark over a removed title, review 10) is not one.
    const length = Math.hypot(dx * before.width, dy * before.height);
    const onBaseline = (n: SeenItem) =>
      length > 0 &&
      Math.abs(
        ((n.from[0] - o.from[0]) * before.width * dy * before.height -
          (n.from[1] - o.from[1]) * before.height * dx * before.width) /
          length,
      ) <= slack;
    // Same direction and vertical size (b, c, d), and a of the same sign. Not the horizontal
    // scale: Paperhold's OCR layer scales each word to its box, and pdf.js gives a joined line
    // the first word's matrix (review 11).
    const sameMatrix = (n: SeenItem) =>
      n.transform.length === o.transform.length &&
      Math.sign(n.transform[0]!) === Math.sign(o.transform[0]!) &&
      [1, 2, 3].every((i) => close(o.transform[i]!, n.transform[i], 0.01));
    const parts = after.items
      .map((n, i) => ({ n, i, mx: (n.from[0] + n.to[0]) / 2, my: (n.from[1] + n.to[1]) / 2 }))
      .filter(
        (p) => !used.has(p.i) && inside(area, p.mx, p.my) && sameMatrix(p.n) && onBaseline(p.n),
      )
      .sort((p, q) => p.mx * dx + p.my * dy - (q.mx * dx + q.my * dy));
    const whole = bare(o.str);
    const gone = deletions(whole, bare(parts.map((p) => p.n.str).join('')));
    if (!gone) return `text ${quote(o.str)} changed where a run was removed`;
    const step = 1 / Math.max(1, whole.length);
    const reach = Math.hypot(dx, dy) * step * 0.6;
    for (const g of gone) {
      const t = (g + 0.5) * step;
      const [x, y] = [o.from[0] + dx * t, o.from[1] + dy * t];
      if (!masks.some((m) => inside(pad(m, reach, reach), x, y))) {
        return `text ${quote(o.str)} lost characters outside the removed text`;
      }
    }
    for (const p of parts) used.add(p.i);
  }
  const extra = after.items.find((_, i) => !used.has(i));
  if (extra) return `text ${quote(extra.str)} is in the saved page but was not in the original`;
  return null;
}

/**
 * The annotations of a page that redaction boxes (`covers`, visual fractions) may remove: those
 * whose box meets one (padded by `PROOF.annotationPadPt`, as core pads), and pop-ups whose
 * parent's box does.
 */
export function coveredAnnotations(page: PageReading, covers: FractionBox[]): SeenAnnotation[] {
  const px = PROOF.annotationPadPt / page.width;
  const py = PROOF.annotationPadPt / page.height;
  const padded = covers.map((c) => pad(c, px, py));
  const hit = (b: unknown) =>
    b !== null && typeof b === 'object' && padded.some((c) => meets(b as FractionBox, c));
  return page.annotations.filter((a) => hit(a.box) || hit(a.parentBox));
}

/**
 * The annotations pdf.js reads on a page before and not after (each counted as often as it
 * appears): what the edit took off. `proofDifference` has checked they are all covered.
 */
export function goneAnnotations(before: PageReading, after: PageReading): SeenAnnotation[] {
  const left = after.annotations.map((x) => JSON.stringify(x));
  const out: SeenAnnotation[] = [];
  for (const a of before.annotations) {
    const k = left.indexOf(JSON.stringify(a));
    if (k >= 0) left.splice(k, 1);
    else out.push(a);
  }
  return out;
}

/** `box` minus `cut`: up to four boxes. */
export function subtractBox(box: FractionBox, cut: FractionBox): FractionBox[] {
  const [x1, y1, x2, y2] = [box.x, box.y, box.x + box.width, box.y + box.height];
  const [cx1, cy1, cx2, cy2] = [cut.x, cut.y, cut.x + cut.width, cut.y + cut.height];
  if (cx1 >= x2 || cx2 <= x1 || cy1 >= y2 || cy2 <= y1) return [box];
  const out: FractionBox[] = [];
  const add = (a: number, b: number, c: number, d: number) => {
    if (c > a && d > b) out.push({ x: a, y: b, width: c - a, height: d - b });
  };
  add(x1, y1, x2, Math.max(y1, cy1)); // above
  add(x1, Math.min(y2, cy2), x2, y2); // below
  const top = Math.max(y1, cy1);
  const bottom = Math.min(y2, cy2);
  add(x1, top, Math.max(x1, cx1), bottom); // left
  add(Math.min(x2, cx2), top, x2, bottom); // right
  return out;
}

/**
 * The render checks for a page with removals or covered annotations (not a pictured page), as
 * the editor runs them and core tests model them (reviews 5 and 6 of amendment 1):
 * - one render with annotations, masking the removed runs and the boxes of the annotations
 *   taken off (where they drew), less where a kept annotation draws, so a kept one that
 *   changes inside a removed one's box is seen (review 6, B3). A kept annotation that draws
 *   nothing on the canvas (`UNDRAWN_WITHOUT_AP`: a link with no appearance stream, as most
 *   are) is not cut out, or a removed highlight under it would be a false refusal (review 7);
 * - when any was taken off, one without annotations masking only the removed runs, so a large
 *   annotation's mask can't hide a change to the page itself.
 */
export function renderChecks(
  before: PageReading,
  after: PageReading,
  removed: FractionBox[],
): { annotations: boolean; masks: FractionBox[] }[] {
  const isBox = (b: unknown): b is FractionBox => !!b && typeof b === 'object';
  const draws = (x: SeenAnnotation) =>
    x.hasAppearance === true || !UNDRAWN_WITHOUT_AP.has(String(x.subtype));
  const kept = after.annotations
    .filter(draws)
    .map((x) => x.box)
    .filter(isBox);
  const gone = goneAnnotations(before, after)
    .flatMap((x) => [x.box, x.parentBox].filter(isBox))
    .flatMap((b) =>
      kept.reduce<FractionBox[]>((parts, k) => parts.flatMap((p) => subtractBox(p, k)), [b]),
    );
  const checks = [{ annotations: true, masks: [...removed, ...gone] }];
  if (gone.length > 0) checks.push({ annotations: false, masks: removed });
  return checks;
}

/**
 * How many pixels of two renders of a page (RGBA, same size) differ by more than
 * `PROOF.channel` in some colour channel, outside `masks` ([x1, y1, x2, y2] in pixels).
 */
export function pixelDifference(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
  width: number,
  height: number,
  masks: [number, number, number, number][],
): number {
  if (a.length !== b.length || a.length !== width * height * 4) return width * height;
  const masked = new Uint8Array(width * height);
  for (const [x1, y1, x2, y2] of masks) {
    for (let y = Math.max(0, Math.floor(y1)); y < Math.min(height, Math.ceil(y2)); y++) {
      masked.fill(
        1,
        y * width + Math.max(0, Math.floor(x1)),
        y * width + Math.min(width, Math.ceil(x2)),
      );
    }
  }
  let count = 0;
  for (let p = 0, i = 0; p < masked.length; p++, i += 4) {
    if (masked[p]) continue;
    if (
      Math.abs(a[i]! - b[i]!) > PROOF.channel ||
      Math.abs(a[i + 1]! - b[i + 1]!) > PROOF.channel ||
      Math.abs(a[i + 2]! - b[i + 2]!) > PROOF.channel
    ) {
      count++;
    }
  }
  return count;
}

/** A pdf.js object store (`page.objs`, `page.commonObjs`). */
export interface PdfjsObjects {
  get(id: string, callback: (data: unknown) => void, onError?: (e: unknown) => void): unknown;
}

/** The parts of a pdf.js page proxy `readDrawing` uses. */
export interface PdfjsDrawingPage {
  getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[] }>;
  objs: PdfjsObjects;
  commonObjs: PdfjsObjects;
  /** The crop box, in default user space. */
  view: number[];
  userUnit: number;
  rotate: number;
}

/**
 * The document's optional content configuration as pdf.js renders with it
 * (`doc.getOptionalContentConfig({ intent: 'display' })`): whether a group or membership
 * dictionary named in an `OC` marker is shown.
 */
export interface PdfjsOptionalContent {
  isVisible(group: unknown): boolean;
}

/**
 * Ids pdf.js puts in operator arguments for objects it sends separately: fonts (`g_d0_f1`,
 * system fonts `g_d0_s1`), images, image masks and shading patterns (`img_p0_1`, global
 * `g_d0_img_p0_1`, Type 3 `g_d0_type3_img_p0_1`). They name the document and count in load
 * order, so they are replaced by the object they name.
 */
const OBJECT_ID = /^g_d\d+_[fs]\d+$|^(g_d\d+_)?(type3_)?(img|mask|pattern)_p\d+_\d+$/;
/** A font as pdf.js sends it (`FontFaceObject`): its fields are getters. */
const FONT_FIELDS = [
  'black',
  'bold',
  'italic',
  'isInvalidPDFjsFont',
  'isType3Font',
  'missingFile',
  'remeasure',
  'vertical',
  'bbox',
  'fontMatrix',
  'fallbackName',
  'mimetype',
  'data',
  'cssFontInfo',
  'systemFontInfo',
  'charProcOperatorList',
] as const;
/** How long one object may take to arrive before the page is refused, in ms. */
const OBJECT_WAIT_MS = 60_000;

async function sha256(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  let hex = '';
  for (const b of d) hex += b.toString(16).padStart(2, '0');
  return hex;
}

/**
 * What pdf.js draws on a page, as it renders it in the editor's preview: one canonical string
 * per operator of its operator list (`AnnotationMode.ENABLE`, so annotation appearances are
 * included, Hidden and NoView ones left out, and form appearances pdf.js generates for
 * /NeedAppearances included), with every object pdf.js sends separately (fonts, images,
 * masks, patterns, Type 3 glyphs) replaced by a digest of its content. Two files whose pages
 * draw the same have equal readings, whatever ids and load order pdf.js used.
 *
 * The operator list is not all a render uses. What else pdf.js 6.5 reads when it renders a
 * page, and how each is covered (ADR 0009, review 7):
 * - the optional content configuration (the catalog's /OCProperties): whether each `OC`
 *   marker's content is shown is decided at render time. Each marker's reading ends in
 *   ` oc:shown` or ` oc:hidden`, from `optionalContent`, so a group shown in one file and
 *   hidden in the other differs;
 * - the viewport: the crop box (`view`), /UserUnit and /Rotate, the first reading;
 * - `transparency`, which pdf.js sends with StartRenderPage before the list: whether the
 *   page's ExtGStates and forms name a blend mode (`hasBlendModes`: used or not, skipping any
 *   it can't fetch). It is not a property of the page alone: pdf.js keeps one cache for the
 *   whole document of objects a page's check walked without finding one, and later pages skip
 *   them (review 9), so the flag depends on which pages were read first. When set, pdf.js
 *   draws the page on a transparent canvas and composites it on white, so a blend mode drawn
 *   anywhere (a Type 3 glyph's own resources, say) blends with transparency instead of white
 *   (review 8). The second reading is pdf.js's own flag, read by wrapping `_startRenderPage`
 *   (`withTransparency`); callers read pages 1 to N in order in both files (`inOrder`);
 * - the app's render options (scale, background, page colours), the same for both files.
 * So: a reader mismatch that changes what the page shows changes the reading, as long as it
 * reaches the render through one of these (review 6: a name, a keyword or a parameter pdf-lib
 * wrote back in another spelling; review 7: an optional content group listed differently;
 * review 8: an unused ExtGState that flips `transparency`). The rest of what pdf.js sends
 * (StartRenderPage's ids, `separateAnnots`, which matters only with an annotation canvas map
 * or the form layer, the renderer worker, which runs the same inputs, and the app's font data)
 * is listed in ADR 0009.
 * `fonts` caches font digests across the pages of one document; `turn` (`inOrder`) reads its
 * pages in order.
 * Image data must arrive as bytes: open the document with `isOffscreenCanvasSupported: false`.
 */
export async function readDrawing(
  page: PdfjsDrawingPage,
  optionalContent: PdfjsOptionalContent,
  fonts: Map<string, Promise<string>> = new Map(),
  turn?: DrawingTurn,
): Promise<string[]> {
  const list = await withTransparency(page, turn);
  const local = new Map<string, Promise<string>>();
  const fetch = (id: string): Promise<string> => {
    const cache = id.startsWith('g_') ? fonts : local;
    let got = cache.get(id);
    if (!got) {
      const store = id.startsWith('g_') ? page.commonObjs : page.objs;
      got = new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`object ${id} never arrived`)),
          OBJECT_WAIT_MS,
        );
        store.get(
          id,
          (data) => {
            clearTimeout(timer);
            resolve(data);
          },
          (e) => {
            clearTimeout(timer);
            reject(e instanceof Error ? e : new Error(String(e)));
          },
        );
      }).then((data) => canonical([data], fetch).then(([text]) => text!));
      cache.set(id, got);
    }
    return got;
  };
  const texts = await canonical(list.argsArray, fetch);
  const view = JSON.stringify([page.view, page.userUnit, page.rotate]);
  return [
    `view ${view}`,
    `transparency ${list.transparency}`,
    ...texts.map((t, i) => {
      const args = list.argsArray[i];
      // beginMarkedContentProps with tag OC: pdf.js's canvas asks the config (`isVisible`).
      const oc = Array.isArray(args) && args[0] === 'OC';
      const shown = oc ? (optionalContent.isVisible(args[1]) ? ' oc:shown' : ' oc:hidden') : '';
      return `${list.fnArray[i]} ${t}${shown}`;
    }),
  ];
}

/**
 * One page's turn in a document's reading order (`inOrder`): `wait` settles when the page
 * before it has had its `transparency` flag computed, `done` lets the next page go.
 */
export interface DrawingTurn {
  wait: Promise<void>;
  done(): void;
}

/**
 * Turns for reading a document's pages in order. pdf.js's `hasBlendModes` keeps a cache for
 * the whole document, so a page's `transparency` flag depends on which pages were checked
 * first (review 9): the proof asks for each page's operator list, 1 to N, only once the page
 * before has its flag, in both files. Only the flag is ordered: fonts, colour spaces and images
 * for up to 8 pages still load at once, so for pdf.js's other document-wide caches the
 * proof's order is a race, not a viewer's. Those are covered by the first gate, which refuses
 * the shapes that make them order-dependent (`orderProblem`, review 10). Take each page's turn
 * synchronously, in page order.
 */
export function inOrder(): () => DrawingTurn {
  let last: Promise<void> = Promise.resolve();
  return () => {
    const wait = last;
    let done!: () => void;
    last = new Promise<void>((resolve) => (done = resolve));
    return { wait, done };
  };
}

/** `PDFPageProxy`'s private parts `withTransparency` uses (pdf.js 6.5). */
interface PdfjsPagePrivate {
  _startRenderPage?: (transparency: boolean, cacheKey: unknown) => void;
  _transport?: {
    getRenderingIntent?: (
      intent: string,
      annotationMode: number,
      printAnnotationStorage: null,
      isEditing: boolean,
      isOpList: boolean,
    ) => { cacheKey: unknown };
  };
}

/** pdf.js's `AnnotationMode.ENABLE`, `getOperatorList`'s default, as the preview renders. */
const ANNOTATION_MODE_ENABLE = 1;

/**
 * The page's operator list, and the `transparency` flag pdf.js sends with it. pdf.js 6.5 gives
 * the flag only to `PDFPageProxy._startRenderPage(transparency, cacheKey)`, so that method is
 * wrapped for the call, and only a call with the operator list's own `cacheKey` counts (worked
 * out as `getOperatorList` does: `_transport.getRenderingIntent(..., isOpList)`). Throws when
 * pdf.js doesn't call it (another pdf.js version, or a list pdf.js had cached): the page then
 * can't be compared, and the proof refuses. With a `turn`, the list is asked for only once the
 * page before has its flag.
 */
async function withTransparency(
  page: PdfjsDrawingPage,
  turn?: DrawingTurn,
): Promise<{ fnArray: number[]; argsArray: unknown[]; transparency: boolean }> {
  const hooked = page as unknown as PdfjsPagePrivate;
  try {
    const start = hooked._startRenderPage;
    const intent = hooked._transport?.getRenderingIntent;
    if (typeof start !== 'function' || typeof intent !== 'function') {
      throw new Error('pdf.js gives no transparency flag');
    }
    const expected = intent.call(
      hooked._transport,
      'display',
      ANNOTATION_MODE_ENABLE,
      null,
      false,
      true,
    ).cacheKey;
    await turn?.wait;
    const own = Object.hasOwn(page, '_startRenderPage');
    let transparency: unknown;
    hooked._startRenderPage = function (this: unknown, flag: boolean, cacheKey: unknown) {
      if (cacheKey === expected) {
        transparency = flag;
        turn?.done();
      }
      start.call(this, flag, cacheKey);
    };
    try {
      const list = await page.getOperatorList();
      if (typeof transparency !== 'boolean') throw new Error('pdf.js sent no transparency flag');
      return { ...list, transparency };
    } finally {
      if (own) hooked._startRenderPage = start;
      else delete hooked._startRenderPage;
    }
  } finally {
    // Never hold up the next page, whatever happened to this one.
    turn?.done();
  }
}

/** Buffers larger than this many bytes are compared by SHA-256, smaller ones in full. */
const DIGEST_BYTES = 1024;

/**
 * Each of `values` as canonical JSON text: object ids replaced by `fetch`'s text for them,
 * large buffers by their digest. One synchronous pass finds what must be fetched or digested,
 * all of it is awaited together, then a second synchronous pass writes the text.
 */
async function canonical(
  values: unknown[],
  fetch: (id: string) => Promise<string>,
): Promise<string[]> {
  const ids = new Set<string>();
  const bigs = new Set<ArrayBufferView>();
  const isFont = (o: Record<string, unknown>) => 'loadedName' in o && 'fallbackName' in o;
  const keysOf = (o: Record<string, unknown>) =>
    isFont(o)
      ? FONT_FIELDS.filter((k) => o[k] !== undefined)
      : Object.keys(o)
          .filter((k) => k !== 'loadedName' && typeof o[k] !== 'function')
          .sort();
  const buffers = new Map<ArrayBuffer, Uint8Array>();
  const viewOf = (v: object): ArrayBufferView | null => {
    if (ArrayBuffer.isView(v)) return v;
    if (!(v instanceof ArrayBuffer)) return null;
    let view = buffers.get(v);
    if (!view) buffers.set(v, (view = new Uint8Array(v)));
    return view;
  };
  // pdf.js's structured clone keeps a glyph used many times as one object: scan and write
  // each object once.
  const scanned = new Set<object>();
  const written = new Map<object, string>();
  const scan = (v: unknown, open: Set<object>): void => {
    if (typeof v === 'string') {
      if (OBJECT_ID.test(v)) ids.add(v);
      return;
    }
    if (v === null || typeof v !== 'object' || open.has(v) || scanned.has(v)) return;
    scanned.add(v);
    const view = viewOf(v);
    if (view) {
      if (view.byteLength > DIGEST_BYTES) bigs.add(view);
      return;
    }
    if (typeof ImageBitmap !== 'undefined' && v instanceof ImageBitmap) {
      throw new Error('an image arrived as a bitmap, so its pixels cannot be compared');
    }
    open.add(v);
    if (Array.isArray(v)) for (const x of v) scan(x, open);
    else if (v instanceof Map) {
      for (const [k, x] of v) {
        scan(k, open);
        scan(x, open);
      }
    } else {
      const o = v as Record<string, unknown>;
      for (const k of keysOf(o)) scan(o[k], open);
    }
    open.delete(v);
  };
  for (const v of values) scan(v, new Set());
  const named = new Map<string, string>();
  const digests = new Map<ArrayBufferView, string>();
  await Promise.all([
    ...[...ids].map(async (id) => named.set(id, await fetch(id))),
    ...[...bigs].map(async (b) =>
      digests.set(b, await sha256(new Uint8Array(b.buffer, b.byteOffset, b.byteLength))),
    ),
  ]);
  const write = (v: unknown, open: Set<object>): string => {
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : JSON.stringify(String(v));
    if (typeof v === 'boolean') return String(v);
    if (typeof v === 'string') {
      // Other names pdf.js gives things carry the document's id too (system fonts: g_d0_sf1).
      return OBJECT_ID.test(v)
        ? `{"object":${named.get(v)!}}`
        : JSON.stringify(v.replace(/g_d\d+_/g, 'g_'));
    }
    if (typeof v !== 'object') return 'null'; // functions
    const view = viewOf(v);
    if (view) {
      const type = JSON.stringify(v.constructor.name);
      if (view.byteLength > DIGEST_BYTES) {
        return `{${type}:"${view.byteLength}:${digests.get(view)!}"}`;
      }
      const items = Array.from(view as unknown as ArrayLike<number>);
      return `{${type}:[${items.join(',')}]}`;
    }
    const known = written.get(v);
    if (known !== undefined) return known;
    if (open.has(v)) return '"[cycle]"';
    open.add(v);
    let out: string;
    if (Array.isArray(v)) out = `[${v.map((x) => write(x, open)).join(',')}]`;
    else if (v instanceof Map) {
      out = `{"Map":[${[...v].map(([k, x]) => `[${write(k, open)},${write(x, open)}]`).join(',')}]}`;
    } else {
      const o = v as Record<string, unknown>;
      out = `{${keysOf(o)
        .map((k) => `${JSON.stringify(k)}:${write(o[k], open)}`)
        .join(',')}}`;
    }
    open.delete(v);
    written.set(v, out);
    return out;
  };
  return values.map((v) => write(v, new Set()));
}

/** Why two readings of a page's drawing (`readDrawing`) differ, or null when they are equal. */
export function drawingDifference(before: string[], after: string[]): string | null {
  const n = Math.min(before.length, after.length);
  if (before[0] !== after[0]) return 'its crop box, unit or turn differs';
  if (before[1] !== after[1]) {
    // pdf.js draws one on a transparent canvas, composited on white, and the other on white.
    return `pdf.js's transparency flag is ${after[1]?.endsWith('true') ? 'on' : 'off'} in the saved file`;
  }
  const shown = / oc:(shown|hidden)$/;
  for (let i = 2; i < n; i++) {
    const [x, y] = [before[i]!, after[i]!];
    if (x === y) continue;
    if (shown.test(x) && x.replace(shown, '') === y.replace(shown, '')) {
      return `optional content at drawing operation ${i - 1} is ${shown.exec(y)![1]} in the saved file`;
    }
    return `drawing operation ${i - 1} differs`;
  }
  if (before.length !== after.length) {
    return `it draws ${after.length - 2} operations instead of ${before.length - 2}`;
  }
  return null;
}

/** The message every refusal by the proof shows. */
export const READ_TWO_WAYS =
  'This file’s parts can be read in more than one way, so nothing can be removed from it safely. Save it again in another PDF app first, then try again.';
