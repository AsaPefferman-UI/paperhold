// Text already on a page, for Edit PDF. Core (inspectText) decides what can be removed and
// where it is; pdf.js supplies what the words say, so the editor only offers a run that pdf.js
// also sees there. After a save, pdf.js reads the result again: the words that were on the
// removed runs must be gone (a second engine checking core's own check), and the whole file is
// searched for other copies of the same words (a hidden OCR layer, say), which are reported.
import { PdfToolsError, type FractionBox, type TextRun } from '@pdf-tools/core';
import type { PDFDocumentProxy } from 'pdfjs-dist';

/** One pdf.js text item: its text, its middle as page fractions, and a key for comparing. */
export interface SeenText {
  str: string;
  x: number;
  y: number;
  key: string;
}

/** A run as the editor shows it. */
export interface LabeledRun {
  run: TextRun;
  /** What pdf.js reads in the run's box. */
  label: string;
}

/** pdf.js's text items of one page (1-based), with their middles in visual fractions. */
export async function seenText(doc: PDFDocumentProxy, pageNumber: number): Promise<SeenText[]> {
  const page = await doc.getPage(pageNumber);
  const viewport = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  const out: SeenText[] = [];
  for (const it of content.items) {
    if (!('str' in it) || it.str.trim() === '') continue;
    const [a, b, , , e, f] = it.transform as number[];
    if (![a, b, e, f].every((v) => Number.isFinite(v))) continue;
    const len = Math.hypot(a!, b!) || 1;
    // Middle of the item, a little above the baseline (along its direction).
    const ux = e! + ((a! / len) * it.width) / 2 - (b! / len) * it.height * 0.3;
    const uy = f! + ((b! / len) * it.width) / 2 + (a! / len) * it.height * 0.3;
    const [vx, vy] = viewport.convertToViewportPoint(ux, uy) as [number, number];
    const t = (it.transform as number[]).map((v) => Math.round(v * 100) / 100).join(',');
    out.push({
      str: it.str,
      x: vx / viewport.width,
      y: vy / viewport.height,
      key: `${it.str}@${t}`,
    });
  }
  page.cleanup();
  return out;
}

/** Slack around a run's box when matching pdf.js items, as a page fraction. */
const TOLERANCE = 0.004;

export const contains = (b: FractionBox, x: number, y: number, slack = TOLERANCE) =>
  x >= b.x - slack && x <= b.x + b.width + slack && y >= b.y - slack && y <= b.y + b.height + slack;

/**
 * The run each item falls in, or -1: the smallest box that holds it exactly, else the smallest
 * that holds it with a little slack (a copy drawn just below must not be taken by the line
 * above).
 */
function owners(runs: TextRun[], items: SeenText[]): number[] {
  const order = runs
    .map((r, i) => [i, r.box.width * r.box.height] as const)
    .sort((p, q) => p[1] - q[1])
    .map(([i]) => i);
  const index = rowIndex(order.map((i) => runs[i]!.box));
  return items.map((it) => {
    // Candidates come back in the order given: smallest box first.
    const near = index.near(it.y, it.y).map((k) => order[k]!);
    return (
      near.find((i) => contains(runs[i]!.box, it.x, it.y, 0)) ??
      near.find((i) => contains(runs[i]!.box, it.x, it.y)) ??
      -1
    );
  });
}

/** Height of a row in the index below, as a page fraction. */
const ROW = 0.01;

/**
 * Boxes bucketed by the rows of the page they cross (with the matching slack), so finding the
 * boxes near a point or box doesn't scan the whole page. Very tall boxes are always checked.
 */
function rowIndex(boxes: FractionBox[]) {
  const rows = new Map<number, number[]>();
  const tall: number[] = [];
  const span = (y1: number, y2: number) =>
    [Math.floor((y1 - TOLERANCE) / ROW), Math.floor((y2 + TOLERANCE) / ROW)] as const;
  boxes.forEach((b, k) => {
    const [r1, r2] = span(b.y, b.y + b.height);
    if (!(r2 - r1 <= 50)) {
      tall.push(k);
      return;
    }
    for (let r = r1; r <= r2; r++) {
      const list = rows.get(r);
      if (list) list.push(k);
      else rows.set(r, [k]);
    }
  });
  return {
    /** Indexes of boxes that may come within the slack of [y1, y2], ascending. */
    near(y1: number, y2: number): number[] {
      const found = new Set(tall);
      const [r1, r2] = span(y1, y2);
      for (let r = r1; r <= Math.min(r2, r1 + 200); r++) {
        for (const k of rows.get(r) ?? []) found.add(k);
      }
      return [...found].sort((a, b) => a - b);
    },
  };
}

/** How much of the smaller of two boxes they share, 0 to 1. */
export function overlapShare(a: FractionBox, b: FractionBox): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  const smaller = Math.min(a.width * a.height, b.width * b.height);
  return smaller > 0 ? (w * h) / smaller : 0;
}

/**
 * Whether two runs draw the same place at about the same size: the same words drawn twice
 * (a fake bold, or a shadow), which pdf.js reports as one, so they are removed together.
 */
export const isDuplicate = (a: TextRun, b: TextRun) =>
  a.id !== b.id &&
  overlapShare(a.box, b.box) >= 0.5 &&
  Math.min(a.box.height, b.box.height) >= 0.7 * Math.max(a.box.height, b.box.height);

/**
 * The runs removing `run` takes out: its replacement-text group and every run drawn over it
 * (and their groups, and so on). `blocked` is a run among them that can't be removed, if any:
 * removing the rest would still leave those words readable.
 */
export function removalSet(
  runs: TextRun[],
  run: TextRun,
): { runs: TextRun[]; blocked: TextRun | undefined } {
  const set = new Map<number, TextRun>([[run.id, run]]);
  const queue = [run];
  for (let r = queue.pop(); r; r = queue.pop()) {
    for (const other of runs) {
      if (set.has(other.id)) continue;
      if ((r.group !== null && other.group === r.group) || isDuplicate(r, other)) {
        set.set(other.id, other);
        queue.push(other);
      }
    }
  }
  const list = runs.filter((r) => set.has(r.id));
  return { runs: list, blocked: list.find((r) => r.editable !== true) };
}

/**
 * Label the runs with what pdf.js reads in them. A run drawn over a labelled run (pdf.js gives
 * both copies to one) takes its label; other runs pdf.js sees nothing in are left out.
 */
export function labelRuns(runs: TextRun[], items: SeenText[]): LabeledRun[] {
  const parts = runs.map(() => [] as SeenText[]);
  owners(runs, items).forEach((owner, i) => {
    const it = items[i]!;
    // The same words drawn twice, a hair apart (fake bold), are read once.
    const twice = (o: SeenText) =>
      o.str === it.str && Math.abs(o.x - it.x) < 0.002 && Math.abs(o.y - it.y) < 0.002;
    if (owner >= 0 && !parts[owner]!.some(twice)) parts[owner]!.push(it);
  });
  const labels = parts.map((p) =>
    p
      .map((it) => it.str)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
  const index = rowIndex(runs.map((r) => r.box));
  return runs.flatMap((run, i) => {
    const copyOf = () =>
      index
        .near(run.box.y, run.box.y + run.box.height)
        .find((j) => labels[j] && isDuplicate(run, runs[j]!));
    const label = labels[i] || labels[copyOf() ?? -1];
    return label ? [{ run, label }] : [];
  });
}

/**
 * Which items lay in a removed run. Items are given to runs among all the page's runs, so one
 * just outside a removed run but inside a kept one stays with the kept one.
 */
function inRemoved(before: SeenText[], removed: TextRun[], all: TextRun[]): boolean[] {
  const runs = [...all, ...removed.filter((r) => !all.some((a) => a.id === r.id))];
  const ids = new Set(removed.map((r) => r.id));
  return owners(runs, before).map((o) => o >= 0 && ids.has(runs[o]!.id));
}

/**
 * Whether every item that lay in a removed run before is gone after. New text (a replacement)
 * may appear; an item drawn the same way as before, at the same place, must not. `all` is
 * every run on the page.
 */
export function removedText(
  before: SeenText[],
  after: SeenText[],
  removed: TextRun[],
  all: TextRun[] = removed,
): { ok: boolean; expected: number } {
  const count = new Map<string, number>();
  for (const it of after) count.set(it.key, (count.get(it.key) ?? 0) + 1);
  const owner = inRemoved(before, removed, all);
  const keep = new Map<string, number>();
  const gone = new Map<string, number>();
  before.forEach((it, i) => {
    const m = owner[i] ? gone : keep;
    m.set(it.key, (m.get(it.key) ?? 0) + 1);
  });
  let expected = 0;
  for (const [key, n] of gone) {
    expected += n;
    if ((count.get(key) ?? 0) > (keep.get(key) ?? 0)) return { ok: false, expected };
  }
  return { ok: true, expected };
}

/** Words too common to say anything about where a removed phrase went. */
const COMMON = new Set(
  'that this with from have were they them then than there their what when which will would your about into been only also more some such each other'.split(
    ' ',
  ),
);

/** The words of a text worth searching for: 4+ letters, or 2+ digits, lower-cased. */
export function significantWords(s: string): string[] {
  const words = s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.filter(
    (w) => !COMMON.has(w) && (/\p{N}{2,}/u.test(w) || (w.match(/\p{L}/gu)?.length ?? 0) >= 4),
  );
}

/**
 * What pdf.js read inside the removed runs, one list of significant words per item: the
 * phrases to look for elsewhere. Items with no significant word are left out.
 */
export function removedWords(
  before: SeenText[],
  removed: TextRun[],
  all: TextRun[] = removed,
): string[][] {
  const owner = inRemoved(before, removed, all);
  const out = new Map<string, string[]>();
  before.forEach((it, i) => {
    if (!owner[i]) return;
    const words = [...new Set(significantWords(it.str))];
    if (words.length > 0) out.set(words.join(' '), words);
  });
  return [...out.values()];
}

/**
 * How many removed phrases can still be read on a page, in text drawn there before the edit
 * too (so not new text such as a replacement). A phrase counts when all its words are there,
 * however pdf.js splits them (a hidden OCR layer often has one item per word).
 */
export function remainingCopies(
  before: SeenText[],
  after: SeenText[],
  phrases: string[][],
): number {
  if (phrases.length === 0) return 0;
  const old = new Set(before.map((it) => it.key));
  const words = new Set(
    after.filter((it) => old.has(it.key)).flatMap((it) => significantWords(it.str)),
  );
  return phrases.filter((p) => p.every((w) => words.has(w))).length;
}

/** Pages searched for other copies of removed words, at most. */
export const SEARCH_PAGES = 2000;

export interface RemovalCheck {
  /** Pages (1-based) where removed phrases can still be read, with how many of them. */
  remaining: { page: number; count: number }[];
  /** Whether the document had more pages than were searched. */
  truncated: boolean;
}

/**
 * Check a saved file with pdf.js. Throws when words that were in a removed run can still be
 * read there; reports other copies of those words anywhere in the file.
 */
export async function checkRemoved(
  original: ArrayBuffer,
  saved: Uint8Array,
  /** Per page index: the runs removed, and every run on that page. */
  removed: Map<number, { removed: TextRun[]; all: TextRun[] }>,
): Promise<RemovalCheck> {
  const { openDocument } = await import('./thumbnails.ts');
  const a = await openDocument(original);
  const b = await openDocument(saved.slice().buffer as ArrayBuffer);
  try {
    const phrases = new Map<string, string[]>();
    for (const [index, { removed: runs, all }] of removed) {
      const before = await seenText(a.doc, index + 1);
      const after = await seenText(b.doc, index + 1);
      if (!removedText(before, after, runs, all).ok) {
        throw new PdfToolsError(
          'internal',
          'Some of the text to remove could still be read in the result, so no file was made. Nothing was changed.',
        );
      }
      for (const p of removedWords(before, runs, all)) phrases.set(p.join(' '), p);
    }
    const pages = Math.min(b.doc.numPages, SEARCH_PAGES);
    const remaining: RemovalCheck['remaining'] = [];
    for (let n = 1; n <= pages; n++) {
      const count = remainingCopies(await seenText(a.doc, n), await seenText(b.doc, n), [
        ...phrases.values(),
      ]);
      if (count > 0) remaining.push({ page: n, count });
    }
    return { remaining, truncated: b.doc.numPages > SEARCH_PAGES };
  } finally {
    await a.destroy();
    await b.destroy();
  }
}
