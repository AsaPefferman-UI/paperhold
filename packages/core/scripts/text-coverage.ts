// Edit PDF release 2 gate: how much of the text pdf.js sees can core remove?
// For every PDF in a folder, every pdf.js text item (non-blank) is matched to core's text runs
// by position: covered when its centre lies in an editable run's box; otherwise it gets the
// reason of the run it lies in, "graphic" when it lies in a form XObject, or "no run".
// Usage: node packages/core/scripts/text-coverage.ts <folder> [--detail]
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { runOp } from '../src/dispatch.ts';
import type { FractionBox, InspectTextResult } from '../src/ops/inspect-text.ts';

const dir = process.argv[2];
const detail = process.argv.includes('--detail');
if (!dir) throw new Error('Usage: text-coverage.ts <folder>');

const TOL = 0.004;
const inside = (b: FractionBox, x: number, y: number) =>
  x >= b.x - TOL && x <= b.x + b.width + TOL && y >= b.y - TOL && y <= b.y + b.height + TOL;

interface Row {
  file: string;
  producer: string;
  pages: number;
  items: number;
  chars: number;
  covered: number;
  coveredChars: number;
  reasons: Map<string, number>;
  /** Covered items whose run box is no more than 3x the item's height (a sanity check). */
  tight: number;
  error?: string;
}

const rows: Row[] = [];
for (const name of readdirSync(dir)
  .filter((f) => f.toLowerCase().endsWith('.pdf'))
  .sort()) {
  const bytes = new Uint8Array(readFileSync(join(dir, name)));
  const row: Row = {
    file: name,
    producer: '',
    pages: 0,
    items: 0,
    chars: 0,
    covered: 0,
    coveredChars: 0,
    reasons: new Map(),
    tight: 0,
  };
  rows.push(row);
  try {
    const meta = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    row.producer = [meta.getCreator(), meta.getProducer()].filter(Boolean).join(' / ').slice(0, 60);
    const out = await runOp(
      'inspectText',
      { file: { name, bytes: bytes.slice().buffer as ArrayBuffer } },
      { progress: () => {} },
    );
    const core = (out.data as InspectTextResult).pages;
    const task = getDocument({ data: bytes.slice(), verbosity: 0 });
    const doc = await task.promise;
    row.pages = doc.numPages;
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const vp = page.getViewport({ scale: 1 });
      const info = core[p - 1]!;
      const content = await page.getTextContent();
      for (const it of content.items) {
        if (!('str' in it) || it.str.trim() === '') continue;
        const [a, b, , , e, f] = it.transform as number[];
        const len = Math.hypot(a!, b!) || 1;
        // Middle of the item, a little above the baseline.
        const ux = e! + ((a! / len) * it.width) / 2 - (b! / len) * it.height * 0.3;
        const uy = f! + ((b! / len) * it.width) / 2 + (a! / len) * it.height * 0.3;
        const [vx, vy] = vp.convertToViewportPoint(ux, uy) as [number, number];
        const x = vx / vp.width;
        const y = vy / vp.height;
        const chars = it.str.trim().length;
        row.items++;
        row.chars += chars;
        const hits = info.runs.filter((r) => inside(r.box, x, y));
        const ok = hits.find((r) => r.editable === true);
        if (ok) {
          const itemH = Math.max(it.height, 1) / vp.height;
          const runs = hits.filter((r) => r.editable === true);
          if (runs.some((r) => Math.min(r.box.height, r.box.width) <= 3 * itemH + 0.01))
            row.tight++;
          row.covered++;
          row.coveredChars += chars;
          continue;
        }
        const reason =
          (hits[0]?.editable as string | undefined) ??
          (info.refuse ? `page:${info.refuse}` : undefined) ??
          (info.graphics.some((g) => inside(g, x, y)) ? 'graphic' : 'no-run');
        row.reasons.set(reason, (row.reasons.get(reason) ?? 0) + chars);
        if (detail) console.error(`${name} p${p} ${reason}: ${JSON.stringify(it.str)}`);
      }
      page.cleanup();
    }
    await task.destroy();
  } catch (err) {
    row.error = (err as Error).message.slice(0, 80);
  }
}

const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : 'n/a');
console.info(
  '| File | Producer | Pages | Text items | Covered (items) | Covered (chars) | Not covered (chars, by reason) | Tight boxes |',
);
console.info('| --- | --- | --- | --- | --- | --- | --- | --- |');
let items = 0;
let covered = 0;
let chars = 0;
let coveredChars = 0;
for (const r of rows) {
  items += r.items;
  covered += r.covered;
  chars += r.chars;
  coveredChars += r.coveredChars;
  const reasons = [...r.reasons].map(([k, v]) => `${k} ${v}`).join(', ') || '-';
  console.info(
    `| ${r.file} | ${r.producer || '?'} | ${r.pages} | ${r.items} | ${pct(r.covered, r.items)} | ${pct(r.coveredChars, r.chars)} | ${r.error ? `error: ${r.error}` : reasons} | ${pct(r.tight, r.covered)} |`,
  );
}
console.info(
  `| **All** | | | ${items} | **${pct(covered, items)}** | **${pct(coveredChars, chars)}** | | |`,
);
