// Edit PDF release 2 acceptance: on real files, removing one text run changes nothing on the
// page outside that run's box. On each of the first MAX_PAGES pages of every PDF in a folder, up
// to RUNS_PER_PAGE seeded random removable runs are removed, one per save, through the edit op
// (which verifies its own result). The page is rendered before and after with pdf.js: every
// changed pixel must lie inside the run's box plus a small margin. With --all, every removable
// run on each of those pages (groups included) is also removed in one save, and pdf.js must find
// no text item left inside any removed run's box. Prints counts per file only, never the text.
// Usage: node packages/core/scripts/text-remove-check.ts <folder> [--all]
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { runOp } from '../src/dispatch.ts';
import type { EditResult } from '../src/ops/edit.ts';
import type { InspectTextResult } from '../src/ops/inspect-text.ts';
import { rng } from '../fuzz/mutate.ts';

const dir = process.argv[2];
if (!dir) throw new Error('Usage: text-remove-check.ts <folder> [--all]');
const all = process.argv.includes('--all');
const MAX_PAGES = 10;
const RUNS_PER_PAGE = 5;
const SCALE = 1;
/** Margin in pixels: antialiasing reaches a little past a glyph's box. */
const MARGIN = 3;
const fonts = fileURLToPath(new URL('../node_modules/pdfjs-dist/standard_fonts/', import.meta.url));
const ctx = { progress: () => {} };
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const random = rng(20261205);

async function render(bytes: Uint8Array, pageNumber: number) {
  const task = getDocument({
    data: bytes.slice(),
    standardFontDataUrl: fonts.replaceAll('\\', '/'),
    verbosity: 0,
  });
  const doc = await task.promise;
  const page = await doc.getPage(pageNumber);
  const viewport = page.getViewport({ scale: SCALE });
  const { createCanvas } = await import('@napi-rs/canvas');
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const context = canvas.getContext('2d');
  await page.render({
    canvas: canvas as unknown as HTMLCanvasElement,
    canvasContext: context as unknown as CanvasRenderingContext2D,
    viewport,
  }).promise;
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  await task.destroy();
  return image;
}

/** Centres of the page's non-blank pdf.js text items, as fractions of the page (top-left origin). */
async function textCentres(bytes: Uint8Array, pageNumber: number) {
  const task = getDocument({ data: bytes.slice(), verbosity: 0 });
  const page = await (await task.promise).getPage(pageNumber);
  const vp = page.getViewport({ scale: 1 });
  const out: { x: number; y: number }[] = [];
  for (const it of (await page.getTextContent()).items) {
    if (!('str' in it) || it.str.trim() === '') continue;
    const [a, b, , , e, f] = it.transform as number[];
    const len = Math.hypot(a!, b!) || 1;
    const ux = e! + ((a! / len) * it.width) / 2 - (b! / len) * it.height * 0.3;
    const uy = f! + ((b! / len) * it.width) / 2 + (a! / len) * it.height * 0.3;
    const [vx, vy] = vp.convertToViewportPoint(ux, uy) as [number, number];
    out.push({ x: vx / vp.width, y: vy / vp.height });
  }
  await task.destroy();
  return out;
}

console.info(
  '| File | Producer | Pages | Runs removed and verified | Clean render diff | Skipped (no removable run) | All runs at once (pages clean) | Failed |',
);
console.info('| --- | --- | --- | --- | --- | --- | --- | --- |');
for (const name of readdirSync(dir)
  .filter((f) => f.toLowerCase().endsWith('.pdf'))
  .sort()) {
  const input = new Uint8Array(readFileSync(join(dir, name)));
  let producer = '?';
  const row = {
    tried: 0,
    removed: 0,
    clean: 0,
    skipped: 0,
    allPages: 0,
    allClean: 0,
    failed: [] as string[],
  };
  try {
    const meta = await PDFDocument.load(input, { ignoreEncryption: true, updateMetadata: false });
    producer = [meta.getCreator(), meta.getProducer()].filter(Boolean).join(' / ').slice(0, 50);
    const out = await runOp('inspectText', { file: { name, bytes: buf(input) } }, ctx);
    const pages = (out.data as InspectTextResult).pages.slice(0, MAX_PAGES);
    for (const page of pages) {
      row.tried++;
      if (all) {
        const runs = page.runs.filter((r) => r.editable === true);
        if (runs.length > 0) {
          row.allPages++;
          try {
            const res = await runOp(
              'edit',
              {
                file: { name, bytes: buf(input) },
                images: [],
                edits: [
                  {
                    kind: 'removeText',
                    page: page.index,
                    hash: page.hash,
                    runs: runs.map((r) => r.id),
                  },
                ],
              },
              ctx,
            );
            const T = 0.002;
            const left = (await textCentres(res.files[0]!.bytes, page.index + 1)).filter((c) =>
              runs.some(
                (r) =>
                  c.x >= r.box.x - T &&
                  c.x <= r.box.x + r.box.width + T &&
                  c.y >= r.box.y - T &&
                  c.y <= r.box.y + r.box.height + T,
              ),
            );
            if (left.length === 0) row.allClean++;
            else row.failed.push(`p${page.index + 1} all: ${left.length} items left`);
          } catch (err) {
            row.failed.push(`p${page.index + 1} all: ${(err as Error).message.slice(0, 60)}`);
          }
        }
      }
      const pool = page.runs.filter((r) => r.editable === true && r.group === null);
      if (pool.length === 0) {
        row.skipped++;
        continue;
      }
      for (let k = 0; k < RUNS_PER_PAGE && pool.length > 0; k++) {
        const run = pool.splice(Math.floor(random() * pool.length), 1)[0]!;
        try {
          const res = await runOp(
            'edit',
            {
              file: { name, bytes: buf(input) },
              images: [],
              edits: [{ kind: 'removeText', page: page.index, hash: page.hash, runs: [run.id] }],
            },
            ctx,
          );
          const removed = (res.data as EditResult).removed;
          if (removed[0]?.runs !== 1) throw new Error('not removed');
          row.removed++;
          const a = await render(input, page.index + 1);
          const b = await render(res.files[0]!.bytes, page.index + 1);
          if (a.width !== b.width || a.height !== b.height) throw new Error('page size changed');
          const x1 = run.box.x * a.width - MARGIN;
          const x2 = (run.box.x + run.box.width) * a.width + MARGIN;
          const y1 = run.box.y * a.height - MARGIN;
          const y2 = (run.box.y + run.box.height) * a.height + MARGIN;
          let outside = 0;
          for (let y = 0; y < a.height; y++) {
            for (let x = 0; x < a.width; x++) {
              const i = (y * a.width + x) * 4;
              if (
                a.data[i] === b.data[i] &&
                a.data[i + 1] === b.data[i + 1] &&
                a.data[i + 2] === b.data[i + 2]
              ) {
                continue;
              }
              if (x < x1 || x > x2 || y < y1 || y > y2) outside++;
            }
          }
          if (outside === 0) row.clean++;
          else row.failed.push(`p${page.index + 1}: ${outside} px outside`);
        } catch (err) {
          row.failed.push(`p${page.index + 1}: ${(err as Error).message.slice(0, 60)}`);
        }
      }
    }
  } catch (err) {
    row.failed.push(`file: ${(err as Error).message.slice(0, 60)}`);
  }
  console.info(
    `| ${name} | ${producer} | ${row.tried} | ${row.removed} | ${row.clean} | ${row.skipped} | ${all ? `${row.allClean}/${row.allPages}` : '-'} | ${row.failed.join('; ') || '-'} |`,
  );
}
