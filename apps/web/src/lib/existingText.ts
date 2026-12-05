// Text already on a page, for Edit PDF. Core (inspectText) decides what can be removed and
// where it is; pdf.js supplies what the words say, so the editor only offers a run that pdf.js
// also sees there. After a save, pdf.js reads the result again: the words that were on the
// removed runs must be gone (a second engine checking core's own check).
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

export const contains = (b: FractionBox, x: number, y: number) =>
  x >= b.x - TOLERANCE &&
  x <= b.x + b.width + TOLERANCE &&
  y >= b.y - TOLERANCE &&
  y <= b.y + b.height + TOLERANCE;

/** The run (smallest box first) each item falls in, or -1. */
function owners(runs: TextRun[], items: SeenText[]): number[] {
  const order = runs
    .map((r, i) => [i, r.box.width * r.box.height] as const)
    .sort((p, q) => p[1] - q[1])
    .map(([i]) => i);
  return items.map((it) => order.find((i) => contains(runs[i]!.box, it.x, it.y)) ?? -1);
}

/** Label the runs with what pdf.js reads in them; runs pdf.js sees nothing in are left out. */
export function labelRuns(runs: TextRun[], items: SeenText[]): LabeledRun[] {
  const parts = runs.map(() => [] as string[]);
  owners(runs, items).forEach((owner, i) => {
    if (owner >= 0) parts[owner]!.push(items[i]!.str);
  });
  return runs.flatMap((run, i) => {
    const label = parts[i]!.join(' ').replace(/\s+/g, ' ').trim();
    return label ? [{ run, label }] : [];
  });
}

/**
 * Whether every item that lay in a removed run before is gone after. New text (a replacement)
 * may appear; an item drawn the same way as before, at the same place, must not.
 */
export function removedText(
  before: SeenText[],
  after: SeenText[],
  removed: TextRun[],
): { ok: boolean; expected: number } {
  const count = new Map<string, number>();
  for (const it of after) count.set(it.key, (count.get(it.key) ?? 0) + 1);
  const owner = owners(removed, before);
  const keep = new Map<string, number>();
  const gone = new Map<string, number>();
  before.forEach((it, i) => {
    const m = owner[i]! >= 0 ? gone : keep;
    m.set(it.key, (m.get(it.key) ?? 0) + 1);
  });
  let expected = 0;
  for (const [key, n] of gone) {
    expected += n;
    if ((count.get(key) ?? 0) > (keep.get(key) ?? 0)) return { ok: false, expected };
  }
  return { ok: true, expected };
}

/** Check a saved file with pdf.js. Throws when removed words can still be read. */
export async function checkRemoved(
  original: ArrayBuffer,
  saved: Uint8Array,
  removed: Map<number, TextRun[]>,
): Promise<void> {
  const { openDocument } = await import('./thumbnails.ts');
  const a = await openDocument(original);
  const b = await openDocument(saved.slice().buffer as ArrayBuffer);
  try {
    for (const [index, runs] of removed) {
      const before = await seenText(a.doc, index + 1);
      const after = await seenText(b.doc, index + 1);
      if (!removedText(before, after, runs).ok) {
        throw new PdfToolsError(
          'internal',
          'Some of the text to remove could still be read in the result, so no file was made. Nothing was changed.',
        );
      }
    }
  } finally {
    await a.destroy();
    await b.destroy();
  }
}
