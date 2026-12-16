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
// the user until `proofDifference` returned null for every page with removals and every page
// kept its size and turn (see `EditResult.proof`). The proof checks that nothing else changed;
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
] as const;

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
    const parts = after.items
      .map((n, i) => ({ n, i, mx: (n.from[0] + n.to[0]) / 2, my: (n.from[1] + n.to[1]) / 2 }))
      .filter((p) => !used.has(p.i) && inside(area, p.mx, p.my))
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
 * whose box meets one (padded by `PROOF.maskPadPt`), and pop-ups whose parent's box does.
 */
export function coveredAnnotations(page: PageReading, covers: FractionBox[]): SeenAnnotation[] {
  const px = PROOF.maskPadPt / page.width;
  const py = PROOF.maskPadPt / page.height;
  const padded = covers.map((c) => pad(c, px, py));
  const hit = (b: unknown) =>
    b !== null && typeof b === 'object' && padded.some((c) => meets(b as FractionBox, c));
  return page.annotations.filter((a) => hit(a.box) || hit(a.parentBox));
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

/** The message every refusal by the proof shows. */
export const READ_TWO_WAYS =
  'This file’s parts can be read in more than one way, so nothing can be removed from it safely. Save it again in another PDF app first, then try again.';
