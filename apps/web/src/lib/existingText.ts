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

/**
 * pdf.js's text items of one page (1-based) whose boxes reach into any of `boxes` (visual
 * fractions, top-down): the redaction check's second reader. It uses pdf.js's own geometry, so
 * text core placed wrongly (fonts, matrices, page boxes it reads differently) is still caught.
 * An item's box runs from a quarter of its height below the baseline to its full height above.
 */
export async function textUnder(
  doc: PDFDocumentProxy,
  pageNumber: number,
  boxes: FractionBox[],
): Promise<string[]> {
  const page = await doc.getPage(pageNumber);
  const viewport = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  const out: string[] = [];
  // A box edge may touch text just outside it (about half a point on a letter page).
  const inset = 0.0008;
  for (const it of content.items) {
    if (!('str' in it) || it.str.trim() === '') continue;
    const [a, b, , , e, f] = it.transform as number[];
    // An item pdf.js can't place could be anywhere.
    if (![a, b, e, f, it.width, it.height].every((v) => Number.isFinite(v))) {
      out.push(it.str);
      continue;
    }
    const len = Math.hypot(a!, b!) || 1;
    const [dx, dy] = [a! / len, b! / len];
    const h = it.height || len;
    const corners = [
      [0, -0.25 * h],
      [it.width, -0.25 * h],
      [it.width, h],
      [0, h],
    ].map(([along, up]) =>
      viewport.convertToViewportPoint(e! + dx * along! - dy * up!, f! + dy * along! + dx * up!),
    ) as [number, number][];
    const xs = corners.map((c) => c[0] / viewport.width);
    const ys = corners.map((c) => c[1] / viewport.height);
    const [x1, x2, y1, y2] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const hit = boxes.some(
      (r) =>
        x1 < r.x + r.width - inset &&
        x2 > r.x + inset &&
        y1 < r.y + r.height - inset &&
        y2 > r.y + inset,
    );
    if (hit) out.push(it.str);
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
export function owners(runs: TextRun[], items: SeenText[]): number[] {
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

/** A page's size in points, for measuring runs in the same units across and down. */
export interface PagePt {
  width: number;
  height: number;
}

/** A run's baseline in points: its start and its length along the baseline. */
function baseline(r: TextRun, pt: PagePt) {
  const [a, b] =
    r.quad.length >= 2
      ? [r.quad[0]!, r.quad[1]!]
      : [
          [r.box.x, r.box.y + r.box.height] as [number, number],
          [r.box.x + r.box.width, r.box.y + r.box.height] as [number, number],
        ];
  const start = { x: a[0] * pt.width, y: a[1] * pt.height };
  return { start, length: Math.hypot(b[0] * pt.width - start.x, b[1] * pt.height - start.y) };
}

/**
 * The runs on the same line as `start`, in reading order: drawn at the same angle, on the same
 * baseline (within a third of the smaller size), and each no more than two ems after the one
 * before, so a second column or a superscript is not taken.
 */
export function lineOf(runs: TextRun[], start: TextRun, pt: PagePt): TextRun[] {
  const rad = (start.angle * Math.PI) / 180;
  // Pages are drawn with y going down, so a counter-clockwise angle points up the screen.
  const dir = { x: Math.cos(rad), y: -Math.sin(rad) };
  const o = baseline(start, pt).start;
  const along = runs
    .filter((r) => Math.abs(((r.angle - start.angle + 540) % 360) - 180) < 0.5)
    .flatMap((r) => {
      const b = baseline(r, pt);
      const dx = b.start.x - o.x;
      const dy = b.start.y - o.y;
      const off = Math.abs(dx * dir.y - dy * dir.x);
      if (off > Math.min(r.size, start.size) / 3) return [];
      return [{ r, t: dx * dir.x + dy * dir.y, len: b.length }];
    })
    .sort((p, q) => p.t - q.t);
  const i = along.findIndex((a) => a.r.id === start.id);
  if (i < 0) return [start];
  const gap = (p: (typeof along)[number], q: (typeof along)[number]) =>
    q.t - (p.t + p.len) <= 2 * Math.max(p.r.size, q.r.size);
  let lo = i;
  let hi = i;
  while (lo > 0 && gap(along[lo - 1]!, along[lo]!)) lo--;
  while (hi < along.length - 1 && gap(along[hi]!, along[hi + 1]!)) hi++;
  return along.slice(lo, hi + 1).map((a) => a.r);
}

/** Runs in reading order: top to bottom by line, then left to right. */
export function readingOrder(runs: TextRun[]): TextRun[] {
  const line = (r: TextRun) => r.box.y + r.box.height;
  return [...runs].sort((a, b) =>
    Math.abs(line(a) - line(b)) > Math.min(a.box.height, b.box.height) / 2
      ? line(a) - line(b)
      : a.box.x - b.box.x,
  );
}

export interface RemovalSet {
  runs: TextRun[];
  blocked: TextRun | undefined;
}

/** Grid cell size for finding copies, as a fraction of the page. */
const CELL = 0.02;

/** The grid cells a box covers, or null when it covers too many (it is then always checked). */
function cells(b: FractionBox): number[] | null {
  const at = (v: number) => Math.max(-1000, Math.min(1000, Math.floor(v / CELL)));
  const [x1, x2, y1, y2] = [at(b.x), at(b.x + b.width), at(b.y), at(b.y + b.height)];
  if (!((x2 - x1 + 1) * (y2 - y1 + 1) <= 64)) return null;
  const out: number[] = [];
  for (let y = y1; y <= y2; y++) for (let x = x1; x <= x2; x++) out.push(y * 4096 + x);
  return out;
}

interface Prepared {
  /** Run indexes by grid cell; `big` holds the runs that cover too many cells. */
  grid: Map<number, number[]>;
  big: number[];
  groups: Map<number, number[]>;
  sets: Map<number, RemovalSet>;
}

/** Per runs array, built once: a grid of the boxes, the runs of each group, and the answers. */
const prepared = new WeakMap<TextRun[], Prepared>();

function prepare(runs: TextRun[]): Prepared {
  const hit = prepared.get(runs);
  if (hit) return hit;
  const p: Prepared = { grid: new Map(), big: [], groups: new Map(), sets: new Map() };
  const push = (m: Map<number, number[]>, key: number, k: number) => {
    const list = m.get(key);
    if (list) list.push(k);
    else m.set(key, [k]);
  };
  runs.forEach((r, k) => {
    if (r.group !== null) push(p.groups, r.group, k);
    const c = cells(r.box);
    if (c) for (const key of c) push(p.grid, key, k);
    else p.big.push(k);
  });
  prepared.set(runs, p);
  return p;
}

/**
 * The runs removing `run` takes out: its replacement-text group and every run drawn over it
 * (and their groups, and so on). `blocked` is a run among them that can't be removed, if any:
 * removing the rest would still leave those words readable.
 *
 * Groups and a grid of the boxes are built once per runs array, and each answer is kept, so
 * asking again on every render costs nothing.
 */
export function removalSet(runs: TextRun[], run: TextRun): RemovalSet {
  const p = prepare(runs);
  const hit = p.sets.get(run.id);
  if (hit) return hit;
  const taken = new Set<number>([run.id]);
  const groupsTaken = new Set<number>();
  const queue = [run];
  const take = (other: TextRun) => {
    if (taken.has(other.id)) return;
    taken.add(other.id);
    queue.push(other);
  };
  // This call's copy of each cell visited, with taken runs dropped as they are met: a run
  // leaves a cell once, so a large group costs about its size, not its size squared.
  const open = new Map<number, number[]>();
  let big = p.big;
  const search = (list: number[], r: TextRun) => {
    const left: number[] = [];
    for (const k of list) {
      const other = runs[k]!;
      if (taken.has(other.id)) continue;
      if (isDuplicate(r, other)) take(other);
      else left.push(k);
    }
    return left;
  };
  for (let r = queue.pop(); r; r = queue.pop()) {
    // Each group is taken whole, once.
    if (r.group !== null && !groupsTaken.has(r.group)) {
      groupsTaken.add(r.group);
      for (const k of p.groups.get(r.group) ?? []) take(runs[k]!);
    }
    // A copy drawn over the run shares at least one of its cells.
    for (const key of cells(r.box) ?? [...p.grid.keys()]) {
      const list = open.get(key) ?? p.grid.get(key);
      if (list) open.set(key, search(list, r));
    }
    big = search(big, r);
  }
  const list = runs.filter((r) => taken.has(r.id));
  const set = { runs: list, blocked: list.find((r) => r.editable !== true) };
  p.sets.set(run.id, set);
  return set;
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

/** Short words that say nothing on their own either (the ones above have 4+ letters). */
const SHORT_COMMON = new Set(
  'a an the and or but nor of to in on at by for as is it its be am are was were not no do did has had he she his her him you your we us our my me i so if up out off all any can may who how why one two new now per via re'.split(
    ' ',
  ),
);

/** All the words of a text, in order, lower-cased. */
const wordsOf = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** The words of a text worth searching for: 4+ letters, or 2+ digits, lower-cased. */
export function significantWords(s: string): string[] {
  return wordsOf(s).filter(
    (w) => !COMMON.has(w) && (/\p{N}{2,}/u.test(w) || (w.match(/\p{L}/gu)?.length ?? 0) >= 4),
  );
}

/**
 * What pdf.js read inside the removed runs: the phrases to look for elsewhere. An item with
 * significant words gives the list of them. One without any ("Ann Lee") is looked for as a
 * whole: a list with one entry, its words in order with spaces, also when each word is an item
 * of its own. A short word on its own ("Bob") is looked for only when nothing else was removed,
 * and one character or common short words never are: they are on almost every page.
 */
export function removedWords(
  before: SeenText[],
  removed: TextRun[],
  all: TextRun[] = removed,
): string[][] {
  const owner = inRemoved(before, removed, all);
  const out = new Map<string, string[]>();
  const alone: string[] = [];
  const whole = (words: string[]) => {
    if (!words.some((w) => w.length > 1 && !SHORT_COMMON.has(w) && !COMMON.has(w))) return;
    if (words.length > 1) out.set(words.join(' '), [words.join(' ')]);
    else alone.push(words[0]!);
  };
  // Short one-word items following each other, read as one phrase.
  let run: string[] = [];
  const endRun = () => {
    whole(run);
    run = [];
  };
  before.forEach((it, i) => {
    if (!owner[i]) return endRun();
    const words = [...new Set(significantWords(it.str))];
    const all = wordsOf(it.str);
    if (words.length === 0 && all.length <= 1) return void run.push(...all);
    endRun();
    if (words.length > 0) out.set(words.join(' '), words);
    else whole(all);
  });
  endRun();
  if (out.size === 0) for (const w of alone) out.set(w, [w]);
  return [...out.values()];
}

/** Tells whether a text (its pieces, in order) holds every word, or whole phrase, of a list. */
function holder(texts: string[]): (phrase: string[]) => boolean {
  const words = texts.flatMap(wordsOf);
  const set = new Set(words);
  const line = ` ${words.join(' ')} `;
  return (phrase) =>
    phrase.length > 0 &&
    phrase.every((w) => (w.includes(' ') ? line.includes(` ${w} `) : set.has(w)));
}

/**
 * How many removed phrases can still be read on a page of the saved file. All of its text
 * counts, not only text drawn there before the edit (review 3b: a page can show text in the
 * saved file that pdf.js never showed in the original), except text the user added on that
 * page (`added`, such as a replacement). A phrase counts when all its words are there, however
 * pdf.js splits them (a hidden OCR layer often has one item per word).
 */
export function remainingCopies(
  before: SeenText[],
  after: SeenText[],
  phrases: string[][],
  added: string[] = [],
): number {
  return copiesOf(before, after, phrases, added).length;
}

/** The removed phrases that can still be read on a page (see remainingCopies). */
export function copiesOf(
  before: SeenText[],
  after: SeenText[],
  phrases: string[][],
  added: string[] = [],
): string[][] {
  if (phrases.length === 0) return [];
  const old = new Set(before.map((it) => it.key));
  const typed = added.map(normalize).filter((t) => t !== '');
  const isAdded = (it: SeenText) => {
    const s = normalize(it.str);
    return s !== '' && typed.some((t) => t.includes(s));
  };
  return phrases.filter(
    holder(after.filter((it) => old.has(it.key) || !isAdded(it)).map((it) => it.str)),
  );
}

/** Pages searched for other copies of removed words, at most. */
export const SEARCH_PAGES = 2000;

/** Page reads kept in flight when reading a whole file with pdf.js. */
export const READ_AHEAD = 8;

/**
 * `read` each item, yielding the results in order while up to `ahead` reads are in flight.
 * Every pdf.js page read is a round trip to its worker; overlapping them hides the trip, which
 * is ~15 ms per message in some engines (WebKit on Windows), against ~1 ms of work. Once the
 * caller stops, no further read starts; a read already started that fails later is ignored.
 */
export async function* readAhead<I, T>(
  items: readonly I[],
  read: (item: I) => Promise<T>,
  ahead = READ_AHEAD,
): AsyncGenerator<[I, T]> {
  const inFlight: Promise<T>[] = [];
  let next = 0;
  for (const item of items) {
    while (next < items.length && inFlight.length < ahead) {
      const p = read(items[next++]!);
      p.catch(() => undefined);
      inFlight.push(p);
    }
    yield [item, await inFlight.shift()!];
  }
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

export interface RemovalCheck {
  /**
   * Pages (1-based) where removed phrases can still be read, with how many of them and which
   * (see removedWords).
   */
  remaining: { page: number; count: number; phrases: string[][] }[];
  /** Whether the document had more pages than were searched. */
  truncated: boolean;
  /**
   * The removed phrases (see removedWords, from what pdf.js read in the removed runs). The
   * workspace keeps them, in memory only, to search the file again before it is downloaded.
   */
  phrases: string[][];
}

/**
 * Check a saved file with pdf.js. Throws when words that were in a removed run can still be
 * read there; reports other copies of those words anywhere in the file. Each page of each file
 * is read once.
 */
export async function checkRemoved(
  original: ArrayBuffer,
  saved: Uint8Array,
  /** Per page index: the runs removed, and every run on that page. */
  removed: Map<number, { removed: TextRun[]; all: TextRun[] }>,
  options: {
    signal?: AbortSignal;
    onProgress?: (f: number) => void;
    /** Per page index: text the user added there, which may repeat removed words. */
    added?: Map<number, string[]>;
  } = {},
): Promise<RemovalCheck> {
  const { openDocument } = await import('./thumbnails.ts');
  const a = await openDocument(original);
  const b = await openDocument(saved);
  const stop = () => {
    if (options.signal?.aborted) throw new PdfToolsError('cancelled');
  };
  try {
    const pages = Math.min(b.doc.numPages, SEARCH_PAGES);
    const steps = removed.size + pages;
    let done = 0;
    const step = () => options.onProgress?.(++done / steps);
    /** Pages read or being read, by index, so the copies search doesn't read them again. */
    const read = new Map<number, Promise<[SeenText[], SeenText[]]>>();
    const both = (index: number) => {
      let hit = read.get(index);
      if (!hit) {
        hit = (async () => {
          stop();
          return Promise.all([seenText(a.doc, index + 1), seenText(b.doc, index + 1)]);
        })();
        read.set(index, hit);
      }
      return hit;
    };
    const phrases = new Map<string, string[]>();
    for await (const [index, [before, after]] of readAhead([...removed.keys()], both)) {
      const { removed: runs, all } = removed.get(index)!;
      if (!removedText(before, after, runs, all).ok) {
        throw new PdfToolsError(
          'internal',
          'Some of the text to remove could still be read in the result, so no file was made. Nothing was changed.',
        );
      }
      for (const p of removedWords(before, runs, all)) phrases.set(p.join(' '), p);
      step();
    }
    const remaining: RemovalCheck['remaining'] = [];
    for await (const [index, [before, after]] of readAhead(range(pages), both)) {
      // Pages not edited were read for this search only.
      if (!removed.has(index)) read.delete(index);
      const found = copiesOf(before, after, [...phrases.values()], options.added?.get(index));
      if (found.length > 0) {
        remaining.push({ page: index + 1, count: found.length, phrases: found });
      }
      step();
    }
    return {
      remaining,
      truncated: b.doc.numPages > SEARCH_PAGES,
      phrases: [...phrases.values()],
    };
  } finally {
    await a.destroy();
    await b.destroy();
  }
}

/**
 * Look through all the text of every page of a file for removed phrases, with nothing to
 * compare against: the workspace's check before a download (docs/plans/single-page-workspace.md,
 * R4), when the version from before a removal may be gone and pages may have moved. All the text
 * counts, text typed in later included: with nothing to compare against, telling a copy left
 * behind from words typed again can't be done safely, and a warning too many is the safe side
 * (review of the workspace removal).
 */
export async function findCopies(
  bytes: Uint8Array,
  groups: { phrases: string[][] }[],
  options: { signal?: AbortSignal; onProgress?: (f: number) => void } = {},
): Promise<Omit<RemovalCheck, 'phrases'>> {
  const wanted = groups.filter((g) => g.phrases.length > 0);
  if (wanted.length === 0) return { remaining: [], truncated: false };
  const { openDocument } = await import('./thumbnails.ts');
  const d = await openDocument(bytes);
  try {
    const pages = Math.min(d.doc.numPages, SEARCH_PAGES);
    const remaining: RemovalCheck['remaining'] = [];
    const read = async (index: number) => {
      if (options.signal?.aborted) throw new PdfToolsError('cancelled');
      return seenText(d.doc, index + 1);
    };
    let done = 0;
    for await (const [index, after] of readAhead(range(pages), read)) {
      const found = new Map<string, string[]>();
      for (const g of wanted) {
        for (const p of copiesOf([], after, g.phrases)) found.set(p.join(' '), p);
      }
      if (found.size > 0) {
        remaining.push({ page: index + 1, count: found.size, phrases: [...found.values()] });
      }
      options.onProgress?.(++done / pages);
    }
    return { remaining, truncated: d.doc.numPages > SEARCH_PAGES };
  } finally {
    await d.destroy();
  }
}

/** Text compared for Find: lower case, runs of white space as one space. */
export const normalize = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * The items of a page that hold `query` (normalised): an item that contains it, or the shortest
 * run of consecutive items whose words, joined with spaces, contain it (a hidden OCR layer often
 * has one item per word). Returns item indexes, each once, in order.
 */
export function matchItems(items: SeenText[], query: string): number[] {
  const q = normalize(query);
  if (!q) return [];
  const words = q.split(' ').length;
  const hits = new Set<number>();
  const norm = items.map((it) => normalize(it.str));
  for (let i = 0; i < norm.length; i++) {
    if (norm[i]!.includes(q)) {
      hits.add(i);
      continue;
    }
    let joined = norm[i]!;
    for (let j = i + 1; j < norm.length && j <= i + words + 1; j++) {
      joined += ` ${norm[j]!}`;
      if (joined.includes(q)) {
        // Shortest only: if it still matches without item i, a later start finds it.
        const rest = norm.slice(i + 1, j + 1).join(' ');
        if (!rest.includes(q)) for (let k = i; k <= j; k++) hits.add(k);
        break;
      }
    }
  }
  return [...hits].sort((a, b) => a - b);
}

/** A page where Find matched: its pdf.js items and which of them hold the words. */
export interface PageMatches {
  /** 0-based. */
  page: number;
  seen: SeenText[];
  hits: number[];
}

/** Search the whole file's text with pdf.js, page by page, up to SEARCH_PAGES pages. */
export async function findText(
  data: ArrayBuffer,
  query: string,
  options: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {},
): Promise<{ pages: PageMatches[]; truncated: boolean }> {
  const { openDocument } = await import('./thumbnails.ts');
  const d = await openDocument(data);
  try {
    const total = Math.min(d.doc.numPages, SEARCH_PAGES);
    const pages: PageMatches[] = [];
    const page = async (index: number) => {
      if (options.signal?.aborted) throw new PdfToolsError('cancelled');
      return seenText(d.doc, index + 1);
    };
    for await (const [index, seen] of readAhead(range(total), page)) {
      const hits = matchItems(seen, query);
      if (hits.length > 0) pages.push({ page: index, seen, hits });
      options.onProgress?.(index + 1, total);
    }
    return { pages, truncated: d.doc.numPages > SEARCH_PAGES };
  } finally {
    await d.destroy();
  }
}

/** The runs holding the matched items (by owner, each once), in reading order. */
export function matchedRuns(runs: TextRun[], m: PageMatches): TextRun[] {
  const own = owners(runs, m.seen);
  const ids = new Set(m.hits.map((i) => own[i]!).filter((o) => o >= 0));
  return readingOrder([...ids].map((i) => runs[i]!));
}

/** The labelled runs that hold any of the phrases (all the words of one). */
export function phraseRuns(labeled: LabeledRun[], phrases: string[][]): LabeledRun[] {
  return labeled.filter((l) => {
    return phrases.some(holder([l.label]));
  });
}
